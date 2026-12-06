//! Ray-traced sun visibility and ambient occlusion (shaders/rt.wgsl) over the streamed voxel
//! columns. JavaScript owns the layout (web/src/v3/occupancy.ts): it allocates ranges in four
//! growable word arenas and writes them here.

use crate::{entry_buffer, entry_view, module, storage, texture, ts_c};

pub const ARENAS: usize = 4; // cols, runs, blocks, directory

pub struct RayTracer {
    bgl: wgpu::BindGroupLayout,
    pipeline: wgpu::ComputePipeline,
    arenas: [wgpu::Buffer; ARENAS],
    words: [u64; ARENAS],
    // One bind group per accumulation parity: output light[i], history light[1 - i].
    groups: [Option<wgpu::BindGroup>; 2],
    pub ready: bool,
    failed: bool,
}

fn arena(device: &wgpu::Device, words: u64) -> wgpu::Buffer {
    device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("rt-arena"),
        size: words.max(4) * 4,
        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC,
        mapped_at_creation: false,
    })
}

impl RayTracer {
    pub fn new(device: &wgpu::Device, _queue: &wgpu::Queue) -> Self {
        use wgpu::ShaderStages as S;
        let c = S::COMPUTE;
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("rt"),
            entries: &[
                crate::uniform(0, c), storage(1, c, true), storage(2, c, true), storage(3, c, true), storage(4, c, true),
                texture(5, c, wgpu::TextureSampleType::Uint),
                wgpu::BindGroupLayoutEntry {
                    binding: 6,
                    visibility: c,
                    ty: wgpu::BindingType::StorageTexture { access: wgpu::StorageTextureAccess::WriteOnly, format: wgpu::TextureFormat::Rgba32Float, view_dimension: wgpu::TextureViewDimension::D2 },
                    count: None,
                },
                storage(7, c, true), storage(8, c, true), storage(9, c, true), storage(10, c, true),
                texture(11, c, wgpu::TextureSampleType::Float { filterable: false }),
                storage(12, c, false),
            ],
        });
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: Some("rt"), bind_group_layouts: &[Some(&bgl)], immediate_size: 0 });
        let src = format!("{}\n{}", include_str!("shaders/decode.wgsl"), include_str!("shaders/rt.wgsl"));
        let m = module(device, "rt", &src);
        let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("rt"),
            layout: Some(&layout),
            module: &m,
            entry_point: Some("main"),
            compilation_options: Default::default(),
            cache: None,
        });
        let words = [4; ARENAS];
        let arenas = words.map(|w| arena(device, w));
        RayTracer { bgl, pipeline, arenas, words, groups: [None, None], ready: false, failed: false }
    }

    pub fn invalidate(&mut self) {
        self.groups = [None, None];
    }

    /// Grows arena `kind` to at least `words`, keeping its contents.
    pub fn reserve(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, kind: usize, words: u64, max_bytes: u64) -> bool {
        if kind >= ARENAS || self.failed {
            return false;
        }
        if words <= self.words[kind] {
            return true;
        }
        if words * 4 > max_bytes {
            crate::log(&format!("renderer v3: ray-tracing scene exceeds the storage buffer limit ({} MB); shadows and AO are off", max_bytes >> 20));
            self.failed = true;
            self.ready = false;
            return false;
        }
        let buf = arena(device, words);
        let mut enc = device.create_command_encoder(&Default::default());
        enc.copy_buffer_to_buffer(&self.arenas[kind], 0, &buf, 0, Some(self.words[kind] * 4));
        queue.submit([enc.finish()]);
        self.arenas[kind] = buf;
        self.words[kind] = words;
        self.groups = [None, None];
        true
    }

    pub fn write(&mut self, queue: &wgpu::Queue, kind: usize, offset: u32, data: &[u32]) {
        if kind >= ARENAS || offset as u64 + data.len() as u64 > self.words[kind] || data.is_empty() {
            return;
        }
        queue.write_buffer(&self.arenas[kind], offset as u64 * 4, bytemuck::cast_slice(data));
        if kind == 3 && !self.failed {
            self.ready = true;
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn trace(
        &mut self,
        device: &wgpu::Device,
        enc: &mut wgpu::CommandEncoder,
        frame: &wgpu::Buffer,
        // Light targets (ping-pong) and which one this frame writes; the other holds the history.
        (lights, cur): ([&wgpu::TextureView; 2], usize),
        vis: &wgpu::TextureView,
        (pool, clusters, visible, tiles, args): (&wgpu::Buffer, &wgpu::Buffer, &wgpu::Buffer, &wgpu::Buffer, &wgpu::Buffer),
        (w, h): (u32, u32),
        qs: Option<&wgpu::QuerySet>,
    ) {
        if !self.ready {
            return;
        }
        let group = self.groups[cur].get_or_insert_with(|| {
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("rt"),
                layout: &self.bgl,
                entries: &[
                    entry_buffer(0, frame), entry_buffer(1, pool), entry_buffer(2, clusters), entry_buffer(3, visible), entry_buffer(4, tiles),
                    entry_view(5, vis), entry_view(6, lights[cur]),
                    entry_buffer(7, &self.arenas[3]), entry_buffer(8, &self.arenas[0]), entry_buffer(9, &self.arenas[1]), entry_buffer(10, &self.arenas[2]),
                    entry_view(11, lights[1 - cur]),
                    entry_buffer(12, args),
                ],
            })
        });
        let mut pass = enc.begin_compute_pass(&wgpu::ComputePassDescriptor { label: Some("rt"), timestamp_writes: ts_c(qs, 3) });
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, &*group, &[]);
        pass.dispatch_workgroups(w.div_ceil(8), h.div_ceil(8), 1);
    }
}
