//! Hierarchical depth (Hi-Z) pyramid for two-phase occlusion culling (shaders/hiz.wgsl).

use crate::{entry_view, module, texture};

pub struct HiZ {
    bgl: wgpu::BindGroupLayout,
    first: wgpu::ComputePipeline,
    down: wgpu::ComputePipeline,
    dummy: wgpu::TextureView,
    full: wgpu::TextureView,
    levels: Vec<(u32, u32, wgpu::BindGroup)>,
}

impl HiZ {
    pub fn new(device: &wgpu::Device) -> Self {
        use wgpu::ShaderStages as S;
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("hiz"),
            entries: &[
                texture(0, S::COMPUTE, wgpu::TextureSampleType::Depth),
                texture(1, S::COMPUTE, wgpu::TextureSampleType::Float { filterable: false }),
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: S::COMPUTE,
                    ty: wgpu::BindingType::StorageTexture { access: wgpu::StorageTextureAccess::WriteOnly, format: wgpu::TextureFormat::R32Float, view_dimension: wgpu::TextureViewDimension::D2 },
                    count: None,
                },
            ],
        });
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: Some("hiz"), bind_group_layouts: &[Some(&bgl)], immediate_size: 0 });
        let m = module(device, "hiz", include_str!("shaders/hiz.wgsl"));
        let pipe = |entry: &str| {
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(entry),
                layout: Some(&layout),
                module: &m,
                entry_point: Some(entry),
                compilation_options: Default::default(),
                cache: None,
            })
        };
        let (first, down) = (pipe("first"), pipe("down"));
        let dummy = Self::texture(device, 1, 1, 1).create_view(&Default::default());
        let full = dummy.clone();
        HiZ { bgl, first, down, dummy, full, levels: vec![] }
    }

    fn texture(device: &wgpu::Device, w: u32, h: u32, mips: u32) -> wgpu::Texture {
        device.create_texture(&wgpu::TextureDescriptor {
            label: Some("hiz"),
            size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
            mip_level_count: mips,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R32Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::STORAGE_BINDING,
            view_formats: &[],
            texture_binding_view_dimension: None,
        })
    }

    /// The whole pyramid, for the cull pass.
    pub fn view(&self) -> &wgpu::TextureView {
        &self.full
    }

    pub fn mips(&self) -> u32 {
        self.levels.len().max(1) as u32
    }

    pub fn resize(&mut self, device: &wgpu::Device, depth: &wgpu::TextureView, w: u32, h: u32) {
        // Power-of-two level 0 covering the half-resolution depth: every level halves exactly (texels past
        // the screen repeat the edge, which stays conservative), within WebGPU's mip count limit.
        let (mut lw, mut lh) = (w.div_ceil(2).max(1).next_power_of_two(), h.div_ceil(2).max(1).next_power_of_two());
        let mut dims = vec![(lw, lh)];
        while lw > 1 || lh > 1 {
            lw = lw.div_ceil(2);
            lh = lh.div_ceil(2);
            dims.push((lw, lh));
        }
        let tex = Self::texture(device, dims[0].0, dims[0].1, dims.len() as u32);
        let mip = |l: u32| tex.create_view(&wgpu::TextureViewDescriptor { base_mip_level: l, mip_level_count: Some(1), ..Default::default() });
        self.levels = dims
            .iter()
            .enumerate()
            .map(|(l, &(dw, dh))| {
                let src = if l == 0 { self.dummy.clone() } else { mip(l as u32 - 1) };
                let dst = mip(l as u32);
                let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("hiz"),
                    layout: &self.bgl,
                    entries: &[entry_view(0, depth), entry_view(1, &src), entry_view(2, &dst)],
                });
                (dw, dh, group)
            })
            .collect();
        self.full = tex.create_view(&Default::default());
    }

    pub fn build(&mut self, enc: &mut wgpu::CommandEncoder, ts: Option<(&wgpu::QuerySet, u32)>) {
        let timestamp_writes = ts.map(|(q, i)| wgpu::ComputePassTimestampWrites { query_set: q, beginning_of_pass_write_index: Some(i), end_of_pass_write_index: Some(i + 1) });
        let mut pass = enc.begin_compute_pass(&wgpu::ComputePassDescriptor { label: Some("hiz"), timestamp_writes });
        for (l, (w, h, group)) in self.levels.iter().enumerate() {
            pass.set_pipeline(if l == 0 { &self.first } else { &self.down });
            pass.set_bind_group(0, group, &[]);
            pass.dispatch_workgroups(w.div_ceil(8), h.div_ceil(8), 1);
        }
    }
}
