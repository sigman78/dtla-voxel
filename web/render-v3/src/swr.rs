//! Experimental compute rasterization of small clusters (shaders/swr.wgsl, shaders/swmerge.wgsl).

use crate::{entry_buffer, module, storage, uniform};

pub struct Swr {
    bgl: wgpu::BindGroupLayout,
    merge_bgl: wgpu::BindGroupLayout,
    // [list 4, list 5] x [depth pass, id pass]
    raster: [[wgpu::ComputePipeline; 2]; 2],
    merge: wgpu::RenderPipeline,
    depth: Option<wgpu::Buffer>,
    id: Option<wgpu::Buffer>,
    group: Option<wgpu::BindGroup>,
    merge_group: Option<wgpu::BindGroup>,
}

impl Swr {
    pub fn new(device: &wgpu::Device) -> Self {
        use wgpu::ShaderStages as S;
        let c = S::COMPUTE;
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("swr"),
            entries: &[uniform(0, c), storage(1, c, true), storage(2, c, true), storage(3, c, true), storage(4, c, true), storage(5, c, false), storage(6, c, false)],
        });
        let f = S::FRAGMENT;
        let merge_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("swmerge"),
            entries: &[uniform(0, f), storage(1, f, true), storage(2, f, true)],
        });
        let layout = |b: &wgpu::BindGroupLayout| device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[Some(b)], immediate_size: 0 });
        let m = module(device, "swr", include_str!("shaders/swr.wgsl"));
        let rl = layout(&bgl);
        let pipe = |list: f64, pass: f64| {
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("swr"),
                layout: Some(&rl),
                module: &m,
                entry_point: Some("main"),
                compilation_options: wgpu::PipelineCompilationOptions { constants: &[("LIST", list), ("PASS", pass)], ..Default::default() },
                cache: None,
            })
        };
        let raster = [[pipe(4.0, 0.0), pipe(4.0, 1.0)], [pipe(5.0, 0.0), pipe(5.0, 1.0)]];
        let mm = module(device, "swmerge", include_str!("shaders/swmerge.wgsl"));
        let merge = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("swmerge"),
            layout: Some(&layout(&merge_bgl)),
            vertex: wgpu::VertexState { module: &mm, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
            primitive: Default::default(),
            depth_stencil: Some(wgpu::DepthStencilState {
                format: wgpu::TextureFormat::Depth32Float,
                depth_write_enabled: Some(true),
                depth_compare: Some(wgpu::CompareFunction::Greater),
                stencil: Default::default(),
                bias: Default::default(),
            }),
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState { module: &mm, entry_point: Some("fs"), compilation_options: Default::default(), targets: &[Some(wgpu::TextureFormat::R32Uint.into())] }),
            multiview_mask: None,
            cache: None,
        });
        Swr { bgl, merge_bgl, raster, merge, depth: None, id: None, group: None, merge_group: None }
    }

    /// Per-pixel buffers for a w x h target (allocated on first use).
    pub fn resize(&mut self, device: &wgpu::Device, w: u32, h: u32) {
        let buf = |label| {
            device.create_buffer(&wgpu::BufferDescriptor { label: Some(label), size: (w as u64 * h as u64).max(1) * 4, usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false })
        };
        self.depth = Some(buf("sw-depth"));
        self.id = Some(buf("sw-id"));
        self.group = None;
        self.merge_group = None;
    }

    pub fn bind(&mut self, device: &wgpu::Device, frame: &wgpu::Buffer, pool: &wgpu::Buffer, clusters: &wgpu::Buffer, visible: &wgpu::Buffer, tiles: &wgpu::Buffer) {
        let (Some(depth), Some(id)) = (&self.depth, &self.id) else { return };
        let b = entry_buffer;
        self.group = Some(device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("swr"),
            layout: &self.bgl,
            entries: &[b(0, frame), b(1, pool), b(2, clusters), b(3, visible), b(4, tiles), b(5, depth), b(6, id)],
        }));
        self.merge_group = Some(device.create_bind_group(&wgpu::BindGroupDescriptor { label: Some("swmerge"), layout: &self.merge_bgl, entries: &[b(0, frame), b(1, depth), b(2, id)] }));
    }

    /// Clears the software depth for this frame.
    pub fn clear(&self, enc: &mut wgpu::CommandEncoder) {
        if let Some(d) = &self.depth {
            enc.clear_buffer(d, 0, None);
        }
    }

    /// Rasterizes list 4 + `phase` (dispatch arguments at `args_offset`) and merges into vis/depth.
    /// `ts`: optional (query set, begin index, end index) around the whole step.
    #[allow(clippy::too_many_arguments)]
    pub fn run(&self, enc: &mut wgpu::CommandEncoder, phase: usize, args: &wgpu::Buffer, args_offset: u64, vis: &wgpu::TextureView, depth: &wgpu::TextureView, ts: Option<(&wgpu::QuerySet, Option<u32>, Option<u32>)>) {
        let (Some(group), Some(merge_group)) = (&self.group, &self.merge_group) else { return };
        {
            let timestamp_writes = ts.and_then(|(q, b, _)| b.map(|b| wgpu::ComputePassTimestampWrites { query_set: q, beginning_of_pass_write_index: Some(b), end_of_pass_write_index: None }));
            let mut pass = enc.begin_compute_pass(&wgpu::ComputePassDescriptor { label: Some("swr"), timestamp_writes });
            pass.set_bind_group(0, group, &[]);
            for p in &self.raster[phase] {
                pass.set_pipeline(p);
                pass.dispatch_workgroups_indirect(args, args_offset);
            }
        }
        let timestamp_writes = ts.and_then(|(q, _, e)| e.map(|e| wgpu::RenderPassTimestampWrites { query_set: q, beginning_of_pass_write_index: None, end_of_pass_write_index: Some(e) }));
        let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("swmerge"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: vis, depth_slice: None, resolve_target: None, ops: wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store } })],
            depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment { view: depth, depth_ops: Some(wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store }), stencil_ops: None }),
            timestamp_writes,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        pass.set_pipeline(&self.merge);
        pass.set_bind_group(0, merge_group, &[]);
        pass.draw(0..3, 0..1);
    }
}
