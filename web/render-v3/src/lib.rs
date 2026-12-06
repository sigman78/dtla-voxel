//! DTLA renderer v3: a WebGPU renderer in Rust (wgpu, compiled to wasm).
//!
//! JavaScript keeps the app: streaming, tile selection, camera, daylight and UI. It mirrors the
//! v2 quad pool and cluster records into GPU storage buffers through this module, and each frame
//! hands over a frame block (camera, lighting, sky; see web/src/v3/frame.ts) and the list of
//! visible tiles. Everything after that runs on the GPU:
//!
//! 1. cull (compute): per-cluster face-direction and frustum tests (plus two-phase Hi-Z occlusion
//!    when enabled), compacted into visible lists and indirect draw arguments;
//! 2. geometry: two indexed indirect draws (base tiles, foliage) into a visibility buffer;
//! 3. lighting (compute, optional): ray-traced sun visibility and ambient occlusion, accumulated
//!    over frames;
//! 4. shade: one full-screen pass of the voxel material and sky;
//! 5. post: bloom, then composite (depth blur, tone mapping, grading) and SMAA into the canvas.

use std::{cell::RefCell, rc::Rc, sync::Arc};
use wasm_bindgen::prelude::*;

mod hiz;
mod post;
mod raytrace;
mod swr;

pub(crate) const FRAME_FLOATS: usize = 236;
// Frame block offsets the renderer writes or reads (see shaders/common.wgsl).
const F_BLOOM: usize = 220;
const F_DOF: usize = 224;
const F_TEMPORAL: usize = 228;
const F_AA: usize = 232;
// Four visible lists (base, foliage; phase 1 and phase 2), each LIST_SIZE clusters.
pub(crate) const LIST_SIZE: u32 = 262_144;
// Lists 4 and 5 feed the compute rasterizer.
const VISIBLE_ENTRIES: u64 = 6 * LIST_SIZE as u64;
pub(crate) const SLOT_CAPACITY: u64 = 1 << 20;
const ARGS_WORDS: u64 = 44; // 32..43: ray-tracing step counters (diagnostics, frame aa.y)
// Timestamp pairs: cull, geometry, hi-z, lighting, shade, composite, occlusion phase 2 (cull + draw),
// compute rasterization (phase 1 raster + merge), bloom, SMAA.
pub(crate) const QUERIES: u32 = 22;
const READBACK_BYTES: u64 = QUERIES as u64 * 8 + ARGS_WORDS * 4;

pub(crate) const COMMON: &str = include_str!("shaders/common.wgsl");

pub(crate) fn log(msg: &str) {
    web_sys::console::log_1(&JsValue::from_str(msg));
}

pub(crate) fn module(device: &wgpu::Device, label: &str, src: &str) -> wgpu::ShaderModule {
    // WGSL directives (diagnostic, enable) must precede every declaration, including the shared prelude.
    let (directives, body): (Vec<&str>, Vec<&str>) = src.lines().partition(|l| l.starts_with("diagnostic(") || l.starts_with("enable "));
    let code = format!("{}\n{COMMON}\n{}", directives.join("\n"), body.join("\n"));
    device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some(label), source: wgpu::ShaderSource::Wgsl(code.into()) })
}

pub(crate) fn storage(binding: u32, vis: wgpu::ShaderStages, read_only: bool) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: vis,
        ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Storage { read_only }, has_dynamic_offset: false, min_binding_size: None },
        count: None,
    }
}
pub(crate) fn uniform(binding: u32, vis: wgpu::ShaderStages) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: vis,
        ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None },
        count: None,
    }
}
pub(crate) fn texture(binding: u32, vis: wgpu::ShaderStages, sample_type: wgpu::TextureSampleType) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: vis,
        ty: wgpu::BindingType::Texture { sample_type, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false },
        count: None,
    }
}
fn sampler_entry(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
        count: None,
    }
}

fn buffer(device: &wgpu::Device, label: &str, size: u64, usage: wgpu::BufferUsages) -> wgpu::Buffer {
    device.create_buffer(&wgpu::BufferDescriptor { label: Some(label), size, usage, mapped_at_creation: false })
}

fn target(device: &wgpu::Device, label: &str, w: u32, h: u32, format: wgpu::TextureFormat, usage: wgpu::TextureUsages) -> wgpu::TextureView {
    device
        .create_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage,
            view_formats: &[],
            texture_binding_view_dimension: None,
        })
        .create_view(&wgpu::TextureViewDescriptor::default())
}

pub(crate) fn image(device: &wgpu::Device, queue: &wgpu::Queue, label: &str, w: u32, h: u32, rgba: &[u8]) -> wgpu::TextureView {
    let tex = device.create_texture(&wgpu::TextureDescriptor {
        label: Some(label),
        size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
        view_formats: &[],
        texture_binding_view_dimension: None,
    });
    if !rgba.is_empty() {
        queue.write_texture(
            wgpu::TexelCopyTextureInfo { texture: &tex, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
            rgba,
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(4 * w), rows_per_image: Some(h) },
            wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
        );
    }
    tex.create_view(&wgpu::TextureViewDescriptor::default())
}

/// Size-dependent render targets.
struct Targets {
    w: u32,
    h: u32,
    vis: wgpu::TextureView,
    depth: wgpu::TextureView,
    hdr: wgpu::TextureView,
    // Ray-traced light, ping-ponged: one is written while the other is the accumulated history.
    light: [wgpu::TextureView; 2],
}

struct Readback {
    buffer: wgpu::Buffer,
    busy: Rc<RefCell<bool>>,
}

#[wasm_bindgen]
pub struct Renderer {
    device: wgpu::Device,
    queue: wgpu::Queue,
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    frame: wgpu::Buffer,
    frame_data: Vec<f32>,
    pool: wgpu::Buffer,
    pool_quads: u64,
    max_buffer: u64,
    clusters: wgpu::Buffer,
    tiles: wgpu::Buffer,
    tile_cap: u64,
    tile_count: u32,
    visible: wgpu::Buffer,
    args: wgpu::Buffer,
    palette: wgpu::Buffer,
    index: wgpu::Buffer,
    lamp: wgpu::TextureView,
    ridge: wgpu::TextureView,
    samp_clamp: wgpu::Sampler,
    samp_repeat: wgpu::Sampler,
    targets: Option<Targets>,
    cull_bgl: wgpu::BindGroupLayout,
    geo_bgl: wgpu::BindGroupLayout,
    shade_bgl: wgpu::BindGroupLayout,
    cull: [wgpu::ComputePipeline; 3],
    geo: [wgpu::RenderPipeline; 4],
    bits: wgpu::Buffer,
    shade: wgpu::RenderPipeline,
    // cull, geometry, shade reading light[0], shade reading light[1]
    groups: Option<[wgpu::BindGroup; 4]>,
    post: post::Post,
    // The light target the next traced frame writes, and the last frame that traced.
    light_cur: usize,
    last_traced: u32,
    hiz: hiz::HiZ,
    rt: raytrace::RayTracer,
    swr: swr::Swr,
    queries: Option<wgpu::QuerySet>,
    resolve: wgpu::Buffer,
    readbacks: Vec<Readback>,
    results: Rc<RefCell<Vec<f64>>>,
    errors: Rc<RefCell<Vec<String>>>,
    frames: u32,
}

pub(crate) fn ts_c(qs: Option<&wgpu::QuerySet>, i: u32) -> Option<wgpu::ComputePassTimestampWrites<'_>> {
    qs.map(|q| wgpu::ComputePassTimestampWrites { query_set: q, beginning_of_pass_write_index: Some(i * 2), end_of_pass_write_index: Some(i * 2 + 1) })
}
pub(crate) fn ts_r(qs: Option<&wgpu::QuerySet>, i: u32) -> Option<wgpu::RenderPassTimestampWrites<'_>> {
    qs.map(|q| wgpu::RenderPassTimestampWrites { query_set: q, beginning_of_pass_write_index: Some(i * 2), end_of_pass_write_index: Some(i * 2 + 1) })
}

pub(crate) fn entry_buffer(i: u32, buf: &wgpu::Buffer) -> wgpu::BindGroupEntry<'_> {
    wgpu::BindGroupEntry { binding: i, resource: buf.as_entire_binding() }
}
pub(crate) fn entry_view(i: u32, view: &wgpu::TextureView) -> wgpu::BindGroupEntry<'_> {
    wgpu::BindGroupEntry { binding: i, resource: wgpu::BindingResource::TextureView(view) }
}

const ARGS_INIT: [u32; ARGS_WORDS as usize] = {
    let mut a = [0u32; ARGS_WORDS as usize];
    let mut l = 0;
    while l < 4 {
        a[l * 5] = 384; // 64 quads x 6 indices per instance (cluster)
        l += 1;
    }
    // Compute raster dispatches (x counted by the cull pass, 1, 1) at words 26 and 29.
    a[27] = 1;
    a[28] = 1;
    a[30] = 1;
    a[31] = 1;
    a
};

#[wasm_bindgen]
impl Renderer {
    /// Creates the renderer on a canvas, or fails when WebGPU or an adapter is unavailable.
    pub async fn create(canvas: web_sys::HtmlCanvasElement) -> Result<Renderer, JsValue> {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor { backends: wgpu::Backends::BROWSER_WEBGPU, ..wgpu::InstanceDescriptor::new_without_display_handle() });
        let (w, h) = (canvas.width().max(1), canvas.height().max(1));
        let surface = instance.create_surface(wgpu::SurfaceTarget::Canvas(canvas)).map_err(|e| JsValue::from_str(&format!("surface: {e}")))?;
        let adapter = instance
            .request_adapter(&wgpu::RequestAdapterOptions { power_preference: wgpu::PowerPreference::HighPerformance, force_fallback_adapter: false, compatible_surface: Some(&surface), ..Default::default() })
            .await
            .map_err(|e| JsValue::from_str(&format!("adapter: {e}")))?;
        let features = adapter.features() & wgpu::Features::TIMESTAMP_QUERY;
        let limits = adapter.limits();
        let (device, queue) = adapter
            .request_device(&wgpu::DeviceDescriptor { label: Some("dtla-v3"), required_features: features, required_limits: limits.clone(), ..Default::default() })
            .await
            .map_err(|e| JsValue::from_str(&format!("device: {e}")))?;
        let errors: Rc<RefCell<Vec<String>>> = Rc::default();
        device.on_uncaptured_error(Arc::new(|e: wgpu::Error| {
            web_sys::console::error_1(&JsValue::from_str(&format!("renderer v3: {e}")));
        }));
        let caps = surface.get_capabilities(&adapter);
        let format = caps.formats.iter().copied().find(|f| matches!(f, wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Rgba8Unorm)).unwrap_or(caps.formats[0]);
        let config = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format,
            width: w,
            height: h,
            present_mode: wgpu::PresentMode::Fifo,
            desired_maximum_frame_latency: 2,
            alpha_mode: wgpu::CompositeAlphaMode::Opaque,
            view_formats: vec![],
            ..surface.get_default_config(&adapter, w, h).ok_or_else(|| JsValue::from_str("surface config"))?
        };
        surface.configure(&device, &config);
        let info = adapter.get_info();
        log(&format!("renderer v3: {} {} ({:?}), timestamps {}", info.vendor, info.name, info.backend, !features.is_empty()));

        use wgpu::BufferUsages as B;
        use wgpu::ShaderStages as S;
        let max_buffer = limits.max_storage_buffer_binding_size.min(limits.max_buffer_size as u64) & !15;
        let frame = buffer(&device, "frame", FRAME_FLOATS as u64 * 4, B::UNIFORM | B::COPY_DST);
        let pool_quads = 1 << 20;
        let pool = buffer(&device, "pool", pool_quads * 16, B::STORAGE | B::COPY_DST | B::COPY_SRC);
        let clusters = buffer(&device, "clusters", SLOT_CAPACITY * 16, B::STORAGE | B::COPY_DST);
        let tile_cap = 1024;
        let tiles = buffer(&device, "tiles", tile_cap * 16, B::STORAGE | B::COPY_DST);
        let visible = buffer(&device, "visible", VISIBLE_ENTRIES * 8, B::STORAGE);
        let args = buffer(&device, "args", ARGS_WORDS * 4, B::STORAGE | B::INDIRECT | B::COPY_DST | B::COPY_SRC);
        let palette = buffer(&device, "palette", 4096 * 4, B::STORAGE | B::COPY_DST);
        let index_data: Vec<u16> = (0..64u16).flat_map(|q| [q * 4, q * 4 + 1, q * 4 + 2, q * 4, q * 4 + 2, q * 4 + 3]).collect();
        let index = buffer(&device, "index", (index_data.len() * 2) as u64, B::INDEX | B::COPY_DST);
        queue.write_buffer(&index, 0, bytemuck::cast_slice(&index_data));
        let lamp = image(&device, &queue, "lamp", 1, 1, &[0, 0, 0, 0]);
        let ridge = image(&device, &queue, "ridge", 1, 1, &[0, 0, 0, 0]);
        let samp_clamp = device.create_sampler(&wgpu::SamplerDescriptor {
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });
        let samp_repeat = device.create_sampler(&wgpu::SamplerDescriptor {
            address_mode_u: wgpu::AddressMode::Repeat,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });

        let cull_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("cull"),
            entries: &[uniform(0, S::COMPUTE), storage(1, S::COMPUTE, true), storage(2, S::COMPUTE, true), storage(3, S::COMPUTE, false), storage(4, S::COMPUTE, false),
                texture(5, S::COMPUTE, wgpu::TextureSampleType::Float { filterable: false }), storage(6, S::COMPUTE, false)],
        });
        let vf = S::VERTEX | S::FRAGMENT;
        let geo_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("geometry"),
            entries: &[uniform(0, vf), storage(1, vf, true), storage(2, vf, true), storage(3, vf, true), storage(4, vf, true)],
        });
        let f = S::FRAGMENT;
        let shade_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("shade"),
            entries: &[
                uniform(0, f), storage(1, f, true), storage(2, f, true), storage(3, f, true), storage(4, f, true), storage(5, f, true),
                texture(6, f, wgpu::TextureSampleType::Uint),
                texture(7, f, wgpu::TextureSampleType::Float { filterable: true }),
                texture(8, f, wgpu::TextureSampleType::Float { filterable: true }),
                sampler_entry(9), sampler_entry(10),
                texture(11, f, wgpu::TextureSampleType::Float { filterable: false }),
            ],
        });
        let layout = |bgl: &wgpu::BindGroupLayout| device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[Some(bgl)], immediate_size: 0 });

        let cull_mod = module(&device, "cull", include_str!("shaders/cull.wgsl"));
        let cull_layout = layout(&cull_bgl);
        let cull = [0.0, 1.0, 2.0].map(|phase| {
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("cull"),
                layout: Some(&cull_layout),
                module: &cull_mod,
                entry_point: Some("main"),
                compilation_options: wgpu::PipelineCompilationOptions { constants: &[("PHASE", phase)], ..Default::default() },
                cache: None,
            })
        });
        let bits = buffer(&device, "visibility-bits", SLOT_CAPACITY / 8 * 2, B::STORAGE | B::COPY_DST);
        let geo_mod = module(&device, "geometry", include_str!("shaders/geometry.wgsl"));
        let geo_layout = layout(&geo_bgl);
        let geo_pipe = |label: &str, base: f64, bias: i32| {
            let constants = [("LIST_BASE", base)];
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(&geo_layout),
                vertex: wgpu::VertexState {
                    module: &geo_mod,
                    entry_point: Some("vs"),
                    compilation_options: wgpu::PipelineCompilationOptions { constants: &constants, ..Default::default() },
                    buffers: &[],
                },
                primitive: wgpu::PrimitiveState { cull_mode: Some(wgpu::Face::Back), front_face: wgpu::FrontFace::Ccw, ..Default::default() },
                depth_stencil: Some(wgpu::DepthStencilState {
                    format: wgpu::TextureFormat::Depth32Float,
                    depth_write_enabled: Some(true),
                    depth_compare: Some(wgpu::CompareFunction::Greater),
                    stencil: Default::default(),
                    bias: wgpu::DepthBiasState { constant: bias, slope_scale: if bias != 0 { 1.0 } else { 0.0 }, clamp: 0.0 },
                }),
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &geo_mod,
                    entry_point: Some("fs"),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::TextureFormat::R32Uint.into())],
                }),
                multiview_mask: None,
                cache: None,
            })
        };
        // Foliage shares faces with its base tile: it wins depth ties (v2: polygon offset -1, -2).
        let geo = [0u32, 1, 2, 3].map(|l| geo_pipe("geometry", (l * LIST_SIZE) as f64, if l & 1 == 1 { 2 } else { 0 }));
        let fullscreen = |label: &str, src: &str, bgl: &wgpu::BindGroupLayout, format: wgpu::TextureFormat| {
            let m = module(&device, label, src);
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(&layout(bgl)),
                vertex: wgpu::VertexState { module: &m, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState { module: &m, entry_point: Some("fs"), compilation_options: Default::default(), targets: &[Some(format.into())] }),
                multiview_mask: None,
                cache: None,
            })
        };
        let shade_src = format!("{}
{}", include_str!("shaders/decode.wgsl"), include_str!("shaders/shade.wgsl"));
        let shade = fullscreen("shade", &shade_src, &shade_bgl, wgpu::TextureFormat::Rgba16Float);
        let post = post::Post::new(&device, format);
        let hiz = hiz::HiZ::new(&device);
        let rt = raytrace::RayTracer::new(&device, &queue);
        let swr = swr::Swr::new(&device);

        let queries = (!features.is_empty()).then(|| device.create_query_set(&wgpu::QuerySetDescriptor { label: Some("timestamps"), ty: wgpu::QueryType::Timestamp, count: QUERIES }));
        let resolve = buffer(&device, "resolve", QUERIES as u64 * 8, B::QUERY_RESOLVE | B::COPY_SRC);
        let readbacks = (0..3)
            .map(|_| Readback { buffer: buffer(&device, "readback", READBACK_BYTES, B::MAP_READ | B::COPY_DST), busy: Rc::default() })
            .collect();
        Ok(Renderer {
            device, queue, surface, config,
            frame, frame_data: vec![0.0; FRAME_FLOATS],
            pool, pool_quads, max_buffer, clusters, tiles, tile_cap, tile_count: 0, visible, args, palette, index,
            lamp, ridge, samp_clamp, samp_repeat, targets: None,
            cull_bgl, geo_bgl, shade_bgl, cull, geo, bits, shade,
            groups: None, post, light_cur: 0, last_traced: 0, hiz, rt, swr, queries, resolve, readbacks,
            results: Rc::new(RefCell::new(vec![0.0; QUERIES as usize / 2 + ARGS_WORDS as usize])),
            errors, frames: 0,
        })
    }

    /// Largest pool the device can bind, in quads.
    pub fn max_pool_quads(&self) -> f64 {
        (self.max_buffer / 16) as f64
    }

    pub fn resize(&mut self, width: u32, height: u32) {
        let (w, h) = (width.max(1), height.max(1));
        if self.config.width == w && self.config.height == h && self.targets.is_some() {
            return;
        }
        self.config.width = w;
        self.config.height = h;
        self.surface.configure(&self.device, &self.config);
        self.targets = None;
        self.groups = None;
    }

    /// Palette entries packed as r | g << 8 | b << 16 | material << 24.
    pub fn set_palette(&mut self, entries: &[u32]) {
        let n = entries.len().min(4096);
        self.queue.write_buffer(&self.palette, 0, bytemuck::cast_slice(&entries[..n]));
    }

    pub fn set_lamp_map(&mut self, width: u32, height: u32, rgba: &[u8]) {
        self.lamp = image(&self.device, &self.queue, "lamp", width, height, rgba);
        self.groups = None;
    }

    pub fn set_ridge(&mut self, width: u32, height: u32, rgba: &[u8]) {
        self.ridge = image(&self.device, &self.queue, "ridge", width, height, rgba);
        self.groups = None;
    }

    /// Grows the GPU pool to at least `quads`, keeping its contents. False when it cannot.
    pub fn pool_reserve(&mut self, quads: f64) -> bool {
        let quads = quads as u64;
        if quads <= self.pool_quads {
            return true;
        }
        if quads * 16 > self.max_buffer {
            return false;
        }
        let pool = buffer(&self.device, "pool", quads * 16, wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC);
        let mut enc = self.device.create_command_encoder(&Default::default());
        enc.copy_buffer_to_buffer(&self.pool, 0, &pool, 0, Some(self.pool_quads * 16));
        self.queue.submit([enc.finish()]);
        self.pool = pool;
        self.pool_quads = quads;
        self.groups = None;
        self.rt.invalidate();
        true
    }

    /// Writes quad records (4 words each) at a pool quad index.
    pub fn pool_write(&mut self, start: u32, words: &[u32]) {
        let end = start as u64 + words.len() as u64 / 4;
        if end > self.pool_quads && !self.pool_reserve((end as f64 * 1.5).max(self.pool_quads as f64 * 1.5)) {
            return;
        }
        self.queue.write_buffer(&self.pool, start as u64 * 16, bytemuck::cast_slice(words));
    }

    /// Writes cluster records (4 words each) at a cluster slot.
    pub fn clusters_write(&mut self, slot: u32, words: &[u32]) {
        if slot as u64 + words.len() as u64 / 4 > SLOT_CAPACITY {
            return;
        }
        self.queue.write_buffer(&self.clusters, slot as u64 * 16, bytemuck::cast_slice(words));
    }

    /// Visible tiles for this frame, 4 words each: slot, count | log2(voxel size) << 24 | foliage << 31,
    /// origin x, origin z (f32 bits).
    pub fn set_tiles(&mut self, words: &[u32]) {
        let n = (words.len() / 4) as u64;
        if n > self.tile_cap {
            self.tile_cap = n.next_power_of_two();
            self.tiles = buffer(&self.device, "tiles", self.tile_cap * 16, wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST);
            self.groups = None;
            self.rt.invalidate();
        }
        if n > 0 {
            self.queue.write_buffer(&self.tiles, 0, bytemuck::cast_slice(words));
        }
        self.tile_count = n as u32;
    }

    /// The frame block (FRAME_FLOATS floats; web/src/v3/frame.ts).
    pub fn set_frame(&mut self, data: &[f32]) {
        let n = data.len().min(FRAME_FLOATS);
        self.frame_data[..n].copy_from_slice(&data[..n]);
    }

    /// Ray-tracing scene (web/src/v3/occupancy.ts): grows word arena `kind` (0 column offsets,
    /// 1 runs, 2 block maxima, 3 cell directory) to at least `words`, keeping its contents.
    /// Returns false when the arena would exceed the device's storage binding limit; ray tracing
    /// then stays off for the session.
    pub fn rt_reserve(&mut self, kind: u32, words: u32) -> bool {
        self.rt.reserve(&self.device, &self.queue, kind as usize, words as u64, self.max_buffer)
    }

    pub fn rt_write(&mut self, kind: u32, offset: u32, data: &[u32]) {
        self.rt.write(&self.queue, kind as usize, offset, data);
    }

    /// Last resolved GPU pass times (ms; cull, geometry, hi-z, lighting, shade, composite, phase 2,
    /// compute raster, bloom, SMAA) followed by the cull counters (DrawIndexedIndirect args and statistics).
    pub fn stats(&self) -> Vec<f64> {
        self.results.borrow().clone()
    }

    /// SMAA lookup textures (RGBA8; area 160 x 560, search 64 x 16). False when the sizes are wrong.
    pub fn set_smaa(&mut self, area: &[u8], search: &[u8]) -> bool {
        self.post.set_smaa(&self.device, &self.queue, area, search)
    }

    pub fn errors(&self) -> Vec<JsValue> {
        self.errors.borrow().iter().map(|e| JsValue::from_str(e)).collect()
    }

    fn ensure_targets(&mut self) {
        if self.targets.is_some() {
            return;
        }
        use wgpu::TextureUsages as U;
        let (w, h) = (self.config.width, self.config.height);
        // Ray-traced light: sun visibility, AO, plane key (read only while the tracer runs).
        let light = ["light-0", "light-1"].map(|l| target(&self.device, l, w.div_ceil(2), h.div_ceil(2), wgpu::TextureFormat::Rgba32Float, U::TEXTURE_BINDING | U::STORAGE_BINDING));
        let depth = target(&self.device, "depth", w, h, wgpu::TextureFormat::Depth32Float, U::RENDER_ATTACHMENT | U::TEXTURE_BINDING);
        self.hiz.resize(&self.device, &depth, w, h);
        if self.frame_data[216] > 0.5 {
            // Compute rasterization (experimental): per-pixel depth and id buffers.
            self.swr.resize(&self.device, w, h);
        }
        let hdr = target(&self.device, "hdr", w, h, wgpu::TextureFormat::Rgba16Float, U::RENDER_ATTACHMENT | U::TEXTURE_BINDING);
        self.post.resize(&self.device, &self.frame, &hdr, w, h);
        self.targets = Some(Targets {
            w,
            h,
            vis: target(&self.device, "vis", w, h, wgpu::TextureFormat::R32Uint, U::RENDER_ATTACHMENT | U::TEXTURE_BINDING),
            depth,
            hdr,
            light,
        });
        self.rt.invalidate();
    }

    fn ensure_groups(&mut self) {
        if self.groups.is_some() {
            return;
        }
        let t = self.targets.as_ref().unwrap();
        let b = entry_buffer;
        let v = entry_view;
        let cull = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("cull"),
            layout: &self.cull_bgl,
            entries: &[b(0, &self.frame), b(1, &self.clusters), b(2, &self.tiles), b(3, &self.visible), b(4, &self.args), v(5, self.hiz.view()), b(6, &self.bits)],
        });
        let geo = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("geometry"),
            layout: &self.geo_bgl,
            entries: &[b(0, &self.frame), b(1, &self.pool), b(2, &self.clusters), b(3, &self.visible), b(4, &self.tiles)],
        });
        let shade = |light: &wgpu::TextureView| {
            self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("shade"),
                layout: &self.shade_bgl,
                entries: &[
                    b(0, &self.frame), b(1, &self.pool), b(2, &self.clusters), b(3, &self.visible), b(4, &self.tiles), b(5, &self.palette),
                    v(6, &t.vis), v(7, &self.lamp), v(8, &self.ridge),
                    wgpu::BindGroupEntry { binding: 9, resource: wgpu::BindingResource::Sampler(&self.samp_clamp) },
                    wgpu::BindGroupEntry { binding: 10, resource: wgpu::BindingResource::Sampler(&self.samp_repeat) },
                    v(11, light),
                ],
            })
        };
        self.groups = Some([cull, geo, shade(&t.light[0]), shade(&t.light[1])]);
        self.swr.bind(&self.device, &self.frame, &self.pool, &self.clusters, &self.visible, &self.tiles);
    }

    /// Renders one frame into the canvas.
    pub fn render(&mut self) -> Result<(), JsValue> {
        let frame_tex = match self.surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(t) | wgpu::CurrentSurfaceTexture::Suboptimal(t) => t,
            _ => {
                self.surface.configure(&self.device, &self.config);
                return Ok(());
            }
        };
        self.ensure_targets();
        self.ensure_groups();
        let occlusion = self.frame_data[208 + 1] > 0.5;
        let swr = self.frame_data[216] > 0.5;
        // Ray-traced shadows and AO need a scene; without one the flags drop (shading reads no light).
        if !self.rt.ready {
            self.frame_data[212] = 0.0;
            self.frame_data[213] = 0.0;
        }
        let traced = self.frame_data[212] > 0.5 || self.frame_data[213] > 0.5;
        self.frames += 1;
        // Accumulation: a small frame index seeds the rays; history from before a frame that did
        // not trace is stale.
        self.frame_data[F_TEMPORAL] = (self.frames % 4096) as f32;
        if traced {
            if self.last_traced + 1 != self.frames {
                self.frame_data[F_TEMPORAL + 2] = 0.0;
                self.frame_data[F_TEMPORAL + 3] = 0.0;
            }
            self.last_traced = self.frames;
            self.light_cur ^= 1;
        }
        let cur = self.light_cur;
        self.frame_data[208 + 2] = self.hiz.mips() as f32;
        self.frame_data[208 + 3] = (self.frames & 1) as f32; // visibility-bit parity (exact, unlike a frame counter in f32)
        self.queue.write_buffer(&self.frame, 0, bytemuck::cast_slice(&self.frame_data));
        self.queue.write_buffer(&self.args, 0, bytemuck::cast_slice(&ARGS_INIT));
        let view = frame_tex.texture.create_view(&wgpu::TextureViewDescriptor::default());
        let mut enc = self.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("frame") });
        let qs = self.queries.as_ref();
        let groups = self.groups.as_ref().unwrap();
        let t = self.targets.as_ref().unwrap();
        if swr {
            self.swr.clear(&mut enc);
        }
        if occlusion {
            // This frame's visibility bits (the half selected by frame parity) start cleared.
            let half = SLOT_CAPACITY / 8;
            enc.clear_buffer(&self.bits, (self.frames as u64 & 1) * half, Some(half));
        }
        let cull = |enc: &mut wgpu::CommandEncoder, phase: usize, ts: Option<wgpu::ComputePassTimestampWrites>| {
            let mut pass = enc.begin_compute_pass(&wgpu::ComputePassDescriptor { label: Some("cull"), timestamp_writes: ts });
            if self.tile_count > 0 {
                pass.set_pipeline(&self.cull[phase]);
                pass.set_bind_group(0, &groups[0], &[]);
                pass.dispatch_workgroups(self.tile_count, 1, 1);
            }
        };
        let draw = |enc: &mut wgpu::CommandEncoder, lists: [usize; 2], clear: bool, ts: Option<wgpu::RenderPassTimestampWrites>| {
            let load_c = if clear { wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT) } else { wgpu::LoadOp::Load };
            let load_d = if clear { wgpu::LoadOp::Clear(0.0) } else { wgpu::LoadOp::Load };
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("geometry"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &t.vis, depth_slice: None, resolve_target: None, ops: wgpu::Operations { load: load_c, store: wgpu::StoreOp::Store } })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment { view: &t.depth, depth_ops: Some(wgpu::Operations { load: load_d, store: wgpu::StoreOp::Store }), stencil_ops: None }),
                timestamp_writes: ts,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_bind_group(0, &groups[1], &[]);
            pass.set_index_buffer(self.index.slice(..), wgpu::IndexFormat::Uint16);
            for l in lists {
                pass.set_pipeline(&self.geo[l]);
                pass.draw_indexed_indirect(&self.args, l as u64 * 20);
            }
        };
        cull(&mut enc, if occlusion { 1 } else { 0 }, ts_c(qs, 0));
        draw(&mut enc, [0, 1], true, ts_r(qs, 1));
        if swr {
            self.swr.run(&mut enc, 0, &self.args, 26 * 4, &t.vis, &t.depth, qs.map(|q| (q, Some(14), Some(15))));
        }
        if occlusion {
            // Pyramid from the phase-1 depth; phase 2 tests everything against it and draws what was missed.
            self.hiz.build(&mut enc, qs.map(|q| (q, 4u32)));
            let p2_begin = qs.map(|q| wgpu::ComputePassTimestampWrites { query_set: q, beginning_of_pass_write_index: Some(12), end_of_pass_write_index: None });
            let p2_end = qs.filter(|_| !swr).map(|q| wgpu::RenderPassTimestampWrites { query_set: q, beginning_of_pass_write_index: None, end_of_pass_write_index: Some(13) });
            cull(&mut enc, 2, p2_begin);
            draw(&mut enc, [2, 3], false, p2_end);
            if swr {
                self.swr.run(&mut enc, 1, &self.args, 29 * 4, &t.vis, &t.depth, qs.map(|q| (q, None, Some(13))));
            }
        }
        if traced {
            self.rt.trace(&self.device, &mut enc, &self.frame, ([&t.light[0], &t.light[1]], cur), &t.vis, (&self.pool, &self.clusters, &self.visible, &self.tiles, &self.args), (t.w.div_ceil(2), t.h.div_ceil(2)), qs);
        }
        {
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("shade"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: &t.hdr, depth_slice: None, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store } })],
                depth_stencil_attachment: None,
                timestamp_writes: ts_r(qs, 4),
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&self.shade);
            pass.set_bind_group(0, &groups[2 + cur], &[]);
            pass.draw(0..3, 0..1);
        }
        let (bloom, smaa) = (self.frame_data[F_BLOOM] > 0.0, self.frame_data[F_AA] > 0.5);
        // The lens depth of field (dof.w) runs its half-resolution passes; v2's blur is all in composite.
        let dof = self.frame_data[F_DOF + 1] > 0.0 && self.frame_data[F_DOF + 3] > 0.5;
        self.post.run(&self.device, &mut enc, &view, bloom, dof, smaa, qs);
        // Statistics: timestamps and cull counters into a free readback buffer (skipped when all are in flight).
        let slot = self.readbacks.iter().position(|r| !*r.busy.borrow());
        if let Some(i) = slot {
            if let Some(q) = qs {
                enc.resolve_query_set(q, 0..QUERIES, &self.resolve, 0);
                enc.copy_buffer_to_buffer(&self.resolve, 0, &self.readbacks[i].buffer, 0, Some(QUERIES as u64 * 8));
            }
            enc.copy_buffer_to_buffer(&self.args, 0, &self.readbacks[i].buffer, QUERIES as u64 * 8, Some(ARGS_WORDS * 4));
        }
        self.queue.submit([enc.finish()]);
        self.queue.present(frame_tex);
        if let Some(i) = slot {
            let rb = &self.readbacks[i];
            *rb.busy.borrow_mut() = true;
            let (buf, busy, results, timed) = (rb.buffer.clone(), rb.busy.clone(), self.results.clone(), qs.is_some());
            rb.buffer.slice(..).map_async(wgpu::MapMode::Read, move |r| {
                if r.is_ok() {
                    {
                        let Ok(data) = buf.slice(..).get_mapped_range() else { *busy.borrow_mut() = false; return; };
                        let ts: &[u64] = bytemuck::cast_slice(&data[..QUERIES as usize * 8]);
                        let words: &[u32] = bytemuck::cast_slice(&data[QUERIES as usize * 8..]);
                        let mut out = results.borrow_mut();
                        for p in 0..QUERIES as usize / 2 {
                            let (a, b) = (ts[p * 2], ts[p * 2 + 1]);
                            out[p] = if timed && b > a { (b - a) as f64 / 1e6 } else { 0.0 };
                        }
                        for (k, w) in words.iter().enumerate() {
                            out[QUERIES as usize / 2 + k] = *w as f64;
                        }
                    }
                    buf.unmap();
                }
                *busy.borrow_mut() = false;
            });
        }
        Ok(())
    }
}
