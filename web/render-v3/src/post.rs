//! Post-processing after shading, as the v2 chain (web/src/post.ts): bloom (shaders/bloom.wgsl),
//! depth of field at half resolution (shaders/dof.wgsl), composite with the depth of field, tone
//! mapping and grading (shaders/composite.wgsl), and SMAA (shaders/smaa.wgsl).

use crate::{entry_buffer, entry_view, module, texture, ts_r, uniform};

// The bloom chain's MIP levels (postprocessing's default), from half resolution down.
const BLOOM_LEVELS: u32 = 8;
const AREA: (u32, u32) = (160, 560);
const SEARCH: (u32, u32) = (64, 16);

struct Targets {
    // Per-level views: down[0..levels], up[0..levels - 1] (up[0] is the result).
    down: Vec<wgpu::TextureView>,
    up: Vec<wgpu::TextureView>,
    // Down passes, then up passes from the smallest.
    bloom_groups: Vec<wgpu::BindGroup>,
    // Depth of field: the half-resolution copy and the gathered result; groups for down, gather.
    dof_half: wgpu::TextureView,
    dof_tiles: wgpu::TextureView,
    dof_out: wgpu::TextureView,
    dof_groups: [wgpu::BindGroup; 3],
    comp: wgpu::BindGroup,
    ldr: wgpu::TextureView,
    edges: wgpu::TextureView,
    weights: wgpu::TextureView,
    smaa: Option<[wgpu::BindGroup; 3]>,
}

pub struct Post {
    bloom_bgl: wgpu::BindGroupLayout,
    down_first: wgpu::RenderPipeline,
    down: wgpu::RenderPipeline,
    up: wgpu::RenderPipeline,
    dof_down: wgpu::RenderPipeline,
    dof_tiles: wgpu::RenderPipeline,
    dof_gather: wgpu::RenderPipeline,
    comp_bgl: wgpu::BindGroupLayout,
    composite: wgpu::RenderPipeline,
    smaa_bgl: wgpu::BindGroupLayout,
    edges: wgpu::RenderPipeline,
    weights: wgpu::RenderPipeline,
    blend: wgpu::RenderPipeline,
    lin: wgpu::Sampler,
    pnt: wgpu::Sampler,
    format: wgpu::TextureFormat,
    // SMAA lookup textures (area, search), uploaded by JavaScript.
    lookup: Option<(wgpu::TextureView, wgpu::TextureView)>,
    t: Option<Targets>,
}

fn sampler(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry { binding, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None }
}

fn tex2d(device: &wgpu::Device, label: &str, (w, h): (u32, u32), mips: u32, format: wgpu::TextureFormat) -> wgpu::Texture {
    device.create_texture(&wgpu::TextureDescriptor {
        label: Some(label),
        size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
        mip_level_count: mips,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
        view_formats: &[],
        texture_binding_view_dimension: None,
    })
}

fn mip_view(t: &wgpu::Texture, level: u32) -> wgpu::TextureView {
    t.create_view(&wgpu::TextureViewDescriptor { base_mip_level: level, mip_level_count: Some(1), ..Default::default() })
}

// A full-screen pass; the target starts cleared (the SMAA edge pass leaves non-edges unwritten).
fn pass<'a>(enc: &'a mut wgpu::CommandEncoder, label: &str, view: &wgpu::TextureView, ts: Option<wgpu::RenderPassTimestampWrites<'a>>) -> wgpu::RenderPass<'a> {
    let load = wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT);
    enc.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some(label),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment { view, depth_slice: None, resolve_target: None, ops: wgpu::Operations { load, store: wgpu::StoreOp::Store } })],
        depth_stencil_attachment: None,
        timestamp_writes: ts,
        occlusion_query_set: None,
        multiview_mask: None,
    })
}

impl Post {
    pub fn new(device: &wgpu::Device, format: wgpu::TextureFormat) -> Self {
        use wgpu::ShaderStages as S;
        let f = S::FRAGMENT;
        let filt = wgpu::TextureSampleType::Float { filterable: true };
        let bloom_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("bloom"),
            entries: &[uniform(0, f), texture(1, f, filt), texture(2, f, filt), sampler(3)],
        });
        let comp_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("composite"),
            entries: &[uniform(0, f), texture(1, f, filt), texture(2, f, filt), sampler(3), texture(4, f, filt)],
        });
        let smaa_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("smaa"),
            entries: &[texture(0, f, filt), texture(1, f, filt), texture(2, f, filt), sampler(3), sampler(4)],
        });
        let pipe = |m: &wgpu::ShaderModule, bgl: &wgpu::BindGroupLayout, entry: &str, format: wgpu::TextureFormat, constants: &[(&str, f64)]| {
            let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[Some(bgl)], immediate_size: 0 });
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(entry),
                layout: Some(&layout),
                vertex: wgpu::VertexState { module: m, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState {
                    module: m,
                    entry_point: Some(entry),
                    compilation_options: wgpu::PipelineCompilationOptions { constants, ..Default::default() },
                    targets: &[Some(format.into())],
                }),
                multiview_mask: None,
                cache: None,
            })
        };
        let hdr = wgpu::TextureFormat::Rgba16Float;
        let bm = module(device, "bloom", include_str!("shaders/bloom.wgsl"));
        let down_first = pipe(&bm, &bloom_bgl, "down", hdr, &[("FIRST", 1.0)]);
        let down = pipe(&bm, &bloom_bgl, "down", hdr, &[]);
        let up = pipe(&bm, &bloom_bgl, "up", hdr, &[]);
        // The depth-of-field passes share the bloom layout (frame, source, an unused support, sampler).
        let dm = module(device, "dof", include_str!("shaders/dof.wgsl"));
        let dof_down = pipe(&dm, &bloom_bgl, "down", hdr, &[]);
        let dof_tiles = pipe(&dm, &bloom_bgl, "tiles", wgpu::TextureFormat::R16Float, &[]);
        let dof_gather = pipe(&dm, &bloom_bgl, "gather", hdr, &[]);
        let cm = module(device, "composite", include_str!("shaders/composite.wgsl"));
        let composite = pipe(&cm, &comp_bgl, "fs", format, &[]);
        // SMAA needs no frame data: a module of its own, without the shared Frame declarations.
        let sm = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("smaa"), source: wgpu::ShaderSource::Wgsl(include_str!("shaders/smaa.wgsl").into()) });
        let edges = pipe(&sm, &smaa_bgl, "edges", wgpu::TextureFormat::Rg8Unorm, &[]);
        let weights = pipe(&sm, &smaa_bgl, "weights", wgpu::TextureFormat::Rgba8Unorm, &[]);
        let blend = pipe(&sm, &smaa_bgl, "blend", format, &[]);
        let lin = device.create_sampler(&wgpu::SamplerDescriptor { mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() });
        let pnt = device.create_sampler(&wgpu::SamplerDescriptor::default());
        Post { bloom_bgl, down_first, down, up, dof_down, dof_tiles, dof_gather, comp_bgl, composite, smaa_bgl, edges, weights, blend, lin, pnt, format, lookup: None, t: None }
    }

    /// SMAA lookup textures as RGBA8 (postprocessing's area 160 x 560 and search 64 x 16 images).
    /// GL samples the search image bottom row first (flipY) and the area image top row first; the
    /// shader's lookups assume that, so the search rows go in reversed.
    pub fn set_smaa(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, area: &[u8], search: &[u8]) -> bool {
        if area.len() != (AREA.0 * AREA.1 * 4) as usize || search.len() != (SEARCH.0 * SEARCH.1 * 4) as usize {
            return false;
        }
        let row = (SEARCH.0 * 4) as usize;
        let flipped: Vec<u8> = search.chunks(row).rev().flatten().copied().collect();
        let a = crate::image(device, queue, "smaa-area", AREA.0, AREA.1, area);
        let s = crate::image(device, queue, "smaa-search", SEARCH.0, SEARCH.1, &flipped);
        self.lookup = Some((a, s));
        if let Some(t) = &mut self.t {
            t.smaa = None;
        }
        true
    }

    pub fn resize(&mut self, device: &wgpu::Device, frame: &wgpu::Buffer, hdr: &wgpu::TextureView, w: u32, h: u32) {
        let half = ((w / 2).max(2), (h / 2).max(2));
        let levels = BLOOM_LEVELS.min(32 - half.0.min(half.1).leading_zeros()).max(2);
        let down_t = tex2d(device, "bloom-down", half, levels, wgpu::TextureFormat::Rgba16Float);
        let up_t = tex2d(device, "bloom-up", half, levels - 1, wgpu::TextureFormat::Rgba16Float);
        let down: Vec<_> = (0..levels).map(|l| mip_view(&down_t, l)).collect();
        let up: Vec<_> = (0..levels - 1).map(|l| mip_view(&up_t, l)).collect();
        let group = |src: &wgpu::TextureView, support: &wgpu::TextureView| {
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("bloom"),
                layout: &self.bloom_bgl,
                entries: &[entry_buffer(0, frame), entry_view(1, src), entry_view(2, support), wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::Sampler(&self.lin) }],
            })
        };
        let mut bloom_groups = Vec::new();
        for l in 0..levels as usize {
            bloom_groups.push(group(if l == 0 { hdr } else { &down[l - 1] }, hdr));
        }
        for l in (0..levels as usize - 1).rev() {
            let src = if l == levels as usize - 2 { &down[l + 1] } else { &up[l + 1] };
            bloom_groups.push(group(src, &down[l]));
        }
        let half_view = |label| tex2d(device, label, half, 1, wgpu::TextureFormat::Rgba16Float).create_view(&Default::default());
        let (dof_half, dof_out) = (half_view("dof-half"), half_view("dof-out"));
        // Tiles of 16 x 16 half-resolution pixels (TILE in dof.wgsl).
        let dof_tiles = tex2d(device, "dof-tiles", (half.0.div_ceil(16), half.1.div_ceil(16)), 1, wgpu::TextureFormat::R16Float).create_view(&Default::default());
        let dof_groups = [group(hdr, hdr), group(&dof_half, hdr), group(&dof_half, &dof_tiles)];
        let comp = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("composite"),
            layout: &self.comp_bgl,
            entries: &[
                entry_buffer(0, frame), entry_view(1, hdr), entry_view(2, &up[0]),
                wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::Sampler(&self.lin) },
                entry_view(4, &dof_out),
            ],
        });
        let view = |label, format| tex2d(device, label, (w, h), 1, format).create_view(&Default::default());
        self.t = Some(Targets {
            down,
            up,
            bloom_groups,
            dof_half,
            dof_tiles,
            dof_out,
            dof_groups,
            comp,
            ldr: view("ldr", self.format),
            edges: view("smaa-edges", wgpu::TextureFormat::Rg8Unorm),
            weights: view("smaa-weights", wgpu::TextureFormat::Rgba8Unorm),
            smaa: None,
        });
    }

    /// Bloom (when `bloom`), the half-resolution depth of field (when `dof`), composite, then SMAA
    /// (when `smaa` and the lookup textures are set) into `out`. Timestamp pairs: composite 5,
    /// bloom 8, SMAA 9, depth of field 10.
    #[allow(clippy::too_many_arguments)]
    pub fn run(&mut self, device: &wgpu::Device, enc: &mut wgpu::CommandEncoder, out: &wgpu::TextureView, bloom: bool, dof: bool, smaa: bool, qs: Option<&wgpu::QuerySet>) {
        let Some(t) = &mut self.t else { return };
        let smaa = smaa && self.lookup.is_some();
        if smaa && t.smaa.is_none() {
            let (area, search) = self.lookup.as_ref().unwrap();
            let g = |a: &wgpu::TextureView, b: &wgpu::TextureView| {
                device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("smaa"),
                    layout: &self.smaa_bgl,
                    entries: &[
                        entry_view(0, a), entry_view(1, b), entry_view(2, search),
                        wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::Sampler(&self.lin) },
                        wgpu::BindGroupEntry { binding: 4, resource: wgpu::BindingResource::Sampler(&self.pnt) },
                    ],
                })
            };
            t.smaa = Some([g(&t.ldr, area), g(&t.edges, area), g(&t.ldr, &t.weights)]);
        }
        let t = &*t;
        if bloom {
            let levels = t.down.len();
            let n = t.bloom_groups.len();
            for (i, g) in t.bloom_groups.iter().enumerate() {
                let (view, pipe) = if i < levels { (&t.down[i], if i == 0 { &self.down_first } else { &self.down }) } else { (&t.up[n - 1 - i], &self.up) };
                let ts = qs.and_then(|q| {
                    (i == 0 || i == n - 1).then(|| wgpu::RenderPassTimestampWrites {
                        query_set: q,
                        beginning_of_pass_write_index: (i == 0).then_some(16),
                        end_of_pass_write_index: (i == n - 1).then_some(17),
                    })
                });
                let mut p = pass(enc, "bloom", view, ts);
                p.set_pipeline(pipe);
                p.set_bind_group(0, g, &[]);
                p.draw(0..3, 0..1);
            }
        }
        if dof {
            let steps = [(&self.dof_down, &t.dof_half), (&self.dof_tiles, &t.dof_tiles), (&self.dof_gather, &t.dof_out)];
            for (i, (pipe, view)) in steps.into_iter().enumerate() {
                let ts = qs.and_then(|q| {
                    (i != 1).then(|| wgpu::RenderPassTimestampWrites {
                        query_set: q,
                        beginning_of_pass_write_index: (i == 0).then_some(20),
                        end_of_pass_write_index: (i == 2).then_some(21),
                    })
                });
                let mut p = pass(enc, "dof", view, ts);
                p.set_pipeline(pipe);
                p.set_bind_group(0, &t.dof_groups[i], &[]);
                p.draw(0..3, 0..1);
            }
        }
        {
            let mut p = pass(enc, "composite", if smaa { &t.ldr } else { out }, ts_r(qs, 5));
            p.set_pipeline(&self.composite);
            p.set_bind_group(0, &t.comp, &[]);
            p.draw(0..3, 0..1);
        }
        if let (true, Some(g)) = (smaa, &t.smaa) {
            let steps = [(&self.edges, &t.edges), (&self.weights, &t.weights), (&self.blend, out)];
            for (i, (pipe, view)) in steps.into_iter().enumerate() {
                let ts = qs.and_then(|q| {
                    (i != 1).then(|| wgpu::RenderPassTimestampWrites {
                        query_set: q,
                        beginning_of_pass_write_index: (i == 0).then_some(18),
                        end_of_pass_write_index: (i == 2).then_some(19),
                    })
                });
                let mut p = pass(enc, "smaa", view, ts);
                p.set_pipeline(pipe);
                p.set_bind_group(0, &g[i], &[]);
                p.draw(0..3, 0..1);
            }
        }
    }
}
