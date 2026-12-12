//! Downsample and blur the desktop on the GPU; map only the small backdrop.

use std::{ptr, slice};
use windows::{
    core::{s, Error, HRESULT, PCSTR, Result},
    Win32::Graphics::{
        Direct3D::{Fxc::D3DCompile, ID3DInclude},
        Direct3D11::*,
        Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R8G8B8A8_UNORM, DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_SAMPLE_DESC},
    },
};

const BLUR: &str = r#"
Texture2D<float4> source : register(t0);
RWTexture2D<float4> target : register(u0);
SamplerState linearClamp : register(s0);

[numthreads(8, 8, 1)]
void downsample(uint3 tid : SV_DispatchThreadID) {
    uint w, h, sw, sh;
    target.GetDimensions(w, h);
    source.GetDimensions(sw, sh);
    if (tid.x >= w || tid.y >= h) return;
    float3 sum = 0;
    if (GLASS_DIV == 4) {
        // Each bilinear tap averages a different 2x2 block.
        float2 base = tid.xy * 4 + 1;
        float2 scale = 1.0 / float2(sw, sh);
        sum = (source.SampleLevel(linearClamp, (base + float2(0, 0)) * scale, 0).rgb
             + source.SampleLevel(linearClamp, (base + float2(2, 0)) * scale, 0).rgb
             + source.SampleLevel(linearClamp, (base + float2(0, 2)) * scale, 0).rgb
             + source.SampleLevel(linearClamp, (base + float2(2, 2)) * scale, 0).rgb) * 0.25;
    } else {
        [loop] for (uint y = 0; y < GLASS_DIV; ++y) {
            [loop] for (uint x = 0; x < GLASS_DIV; ++x) {
                sum += source.Load(int3(tid.xy * GLASS_DIV + uint2(x, y), 0)).rgb;
            }
        }
        sum /= GLASS_DIV * GLASS_DIV;
    }
    target[tid.xy] = float4(sum, 1);
}

float3 blur(float2 uv, float2 step) {
    float3 sum = GLASS_CENTER_WEIGHT * source.SampleLevel(linearClamp, uv, 0).rgb;
    [unroll] for (int k = 0; k < GLASS_PAIR_COUNT; ++k) {
        float2 offset = step * GLASS_PAIRS[k].x;
        sum += GLASS_PAIRS[k].y * (source.SampleLevel(linearClamp, uv - offset, 0).rgb
                                + source.SampleLevel(linearClamp, uv + offset, 0).rgb);
    }
    return sum;
}

[numthreads(8, 8, 1)]
void horizontal(uint3 tid : SV_DispatchThreadID) {
    uint w, h;
    target.GetDimensions(w, h);
    if (tid.x >= w || tid.y >= h) return;
    float2 uv = (tid.xy + 0.5) / float2(w, h);
    target[tid.xy] = float4(blur(uv, float2(1.0 / w, 0.0)), 1.0);
}

[numthreads(8, 8, 1)]
void vertical(uint3 tid : SV_DispatchThreadID) {
    uint w, h;
    target.GetDimensions(w, h);
    if (tid.x >= w || tid.y >= h) return;
    float2 uv = (tid.xy + 0.5) / float2(w, h);
    float3 rgb = blur(uv, float2(0.0, 1.0 / h));
    float luma = dot(rgb, float3(0.213, 0.715, 0.072));
    target[tid.xy] = float4(saturate((luma + 1.6 * (rgb - luma)) * 1.04), 1.0);
}
"#;

pub(crate) struct GpuGlass {
    width: u32,
    height: u32,
    input: ID3D11Texture2D,
    input_view: ID3D11ShaderResourceView,
    reduced_read: ID3D11ShaderResourceView,
    reduced_write: ID3D11UnorderedAccessView,
    middle_read: ID3D11ShaderResourceView,
    middle_write: ID3D11UnorderedAccessView,
    output: ID3D11Texture2D,
    output_write: ID3D11UnorderedAccessView,
    staging: ID3D11Texture2D,
    downsample: ID3D11ComputeShader,
    horizontal: ID3D11ComputeShader,
    vertical: ID3D11ComputeShader,
    sampler: ID3D11SamplerState,
}

impl GpuGlass {
    pub(crate) fn new(device: &ID3D11Device, width: u32, height: u32, div: u32) -> Result<Self> {
        if div == 0 || width < div || height < div {
            return Err(Error::new(HRESULT(0x80070057u32 as i32), "Invalid backdrop dimensions"));
        }
        let shader_source = glass_shader_source(div);
        let downsample = shader(device, &shader_source, s!("downsample"))?;
        let horizontal = shader(device, &shader_source, s!("horizontal"))?;
        let vertical = shader(device, &shader_source, s!("vertical"))?;
        let mut desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_SHADER_RESOURCE.0 as u32,
            ..Default::default()
        };
        // Capture surfaces aren't required to expose a shader resource view.
        let input = texture(device, &desc)?;
        let input_view = read_view(device, &input)?;
        desc.Width /= div;
        desc.Height /= div;
        desc.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
        desc.BindFlags |= D3D11_BIND_UNORDERED_ACCESS.0 as u32;
        let reduced = texture(device, &desc)?;
        let reduced_read = read_view(device, &reduced)?;
        let reduced_write = write_view(device, &reduced)?;
        let middle = texture(device, &desc)?;
        let middle_read = read_view(device, &middle)?;
        let middle_write = write_view(device, &middle)?;
        desc.BindFlags = D3D11_BIND_UNORDERED_ACCESS.0 as u32;
        desc.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
        let output = texture(device, &desc)?;
        let output_write = write_view(device, &output)?;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.BindFlags = 0;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        let staging = texture(device, &desc)?;
        let mut sampler = None;
        unsafe {
            device.CreateSamplerState(&D3D11_SAMPLER_DESC {
                Filter: D3D11_FILTER_MIN_MAG_MIP_LINEAR,
                AddressU: D3D11_TEXTURE_ADDRESS_CLAMP,
                AddressV: D3D11_TEXTURE_ADDRESS_CLAMP,
                AddressW: D3D11_TEXTURE_ADDRESS_CLAMP,
                MaxAnisotropy: 1,
                ComparisonFunc: D3D11_COMPARISON_NEVER,
                MaxLOD: f32::MAX,
                ..Default::default()
            }, Some(&mut sampler))?;
        }
        Ok(Self { width: desc.Width, height: desc.Height, input, input_view, reduced_read, reduced_write,
            middle_read, middle_write, output, output_write, staging, downsample, horizontal, vertical,
            sampler: sampler.unwrap() })
    }

    pub(crate) fn frame(&self, context: &ID3D11DeviceContext, captured: &ID3D11Texture2D, pixels: &mut Vec<u8>) -> Result<()> {
        let row_bytes = self.width as usize * 4;
        pixels.resize(row_bytes * self.height as usize, 0);
        unsafe {
            context.CopyResource(&self.input, captured);
            context.CSSetSamplers(0, Some(&[Some(self.sampler.clone())]));
            self.dispatch(context, &self.downsample, &self.input_view, &self.reduced_write);
            self.dispatch(context, &self.horizontal, &self.reduced_read, &self.middle_write);
            self.dispatch(context, &self.vertical, &self.middle_read, &self.output_write);
            context.CopyResource(&self.staging, &self.output);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            context.Map(&self.staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            for (index, row) in pixels.chunks_exact_mut(row_bytes).enumerate() {
                let source = mapped.pData.cast::<u8>().add(index * mapped.RowPitch as usize);
                ptr::copy_nonoverlapping(source, row.as_mut_ptr(), row_bytes);
            }
            context.Unmap(&self.staging, 0);
        }
        Ok(())
    }

    unsafe fn dispatch(&self, context: &ID3D11DeviceContext, shader: &ID3D11ComputeShader,
        input: &ID3D11ShaderResourceView, output: &ID3D11UnorderedAccessView) {
        context.CSSetShader(shader, None);
        context.CSSetShaderResources(0, Some(&[Some(input.clone())]));
        context.CSSetUnorderedAccessViews(0, 1, Some(&Some(output.clone())), None);
        context.Dispatch(self.width.div_ceil(8), self.height.div_ceil(8), 1);
        // The first pass's UAV becomes the second pass's SRV.
        context.CSSetUnorderedAccessViews(0, 1, Some(&None), None);
        context.CSSetShaderResources(0, Some(&[None]));
    }
}

fn glass_shader_source(div: u32) -> String {
    let sigma = 26.0 / f64::from(div);
    // Truncate the Gaussian at three standard deviations, then pair adjacent taps.
    // Bilinear sampling at their weighted position reproduces both pixel weights.
    let radius = (sigma * 3.0).ceil() as usize;
    let weights: Vec<_> = (0..=radius)
        .map(|i| (-0.5 * (i as f64 / sigma).powi(2)).exp())
        .collect();
    let total = weights[0] + 2.0 * weights[1..].iter().sum::<f64>();
    let pairs: Vec<_> = (1..=radius).step_by(2).map(|i| {
        let left = weights[i];
        let right = weights.get(i + 1).copied().unwrap_or(0.0);
        let weight = left + right;
        format!("float2({:.9}, {:.9})", i as f64 + right / weight, weight / total)
    }).collect();
    format!("#define GLASS_DIV {div}\n#define GLASS_CENTER_WEIGHT {:.9}\n#define GLASS_PAIR_COUNT {}\nstatic const float2 GLASS_PAIRS[GLASS_PAIR_COUNT] = {{ {} }};\n{BLUR}",
        weights[0] / total, pairs.len(), pairs.join(", "))
}

fn shader(device: &ID3D11Device, source: &str, entry: PCSTR) -> Result<ID3D11ComputeShader> {
    let mut code = None;
    let mut diagnostics = None;
    unsafe {
        if let Err(error) = D3DCompile(source.as_ptr().cast(), source.len(), PCSTR::null(), None,
            None::<&ID3DInclude>, entry, s!("cs_5_0"), 0, 0, &mut code, Some(&mut diagnostics)) {
            if let Some(blob) = diagnostics {
                let bytes = slice::from_raw_parts(blob.GetBufferPointer().cast::<u8>(), blob.GetBufferSize());
                return Err(Error::new(error.code(), String::from_utf8_lossy(bytes).trim_end_matches('\0')));
            }
            return Err(error);
        }
        let code = code.unwrap();
        let bytes = slice::from_raw_parts(code.GetBufferPointer().cast::<u8>(), code.GetBufferSize());
        let mut shader = None;
        device.CreateComputeShader(bytes, None::<&ID3D11ClassLinkage>, Some(&mut shader))?;
        Ok(shader.unwrap())
    }
}

fn texture(device: &ID3D11Device, desc: &D3D11_TEXTURE2D_DESC) -> Result<ID3D11Texture2D> {
    let mut texture = None;
    unsafe { device.CreateTexture2D(desc, None, Some(&mut texture))?; }
    Ok(texture.unwrap())
}

fn read_view(device: &ID3D11Device, texture: &ID3D11Texture2D) -> Result<ID3D11ShaderResourceView> {
    let mut view = None;
    unsafe { device.CreateShaderResourceView(texture, None, Some(&mut view))?; }
    Ok(view.unwrap())
}

fn write_view(device: &ID3D11Device, texture: &ID3D11Texture2D) -> Result<ID3D11UnorderedAccessView> {
    let mut view = None;
    unsafe { device.CreateUnorderedAccessView(texture, None, Some(&mut view))?; }
    Ok(view.unwrap())
}
