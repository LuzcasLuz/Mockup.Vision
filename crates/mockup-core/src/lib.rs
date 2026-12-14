//! Mockup Vision — Pure-Rust SIMD128 WebAssembly Core Engine
//! Zero external runtime dependencies, zero-copy linear memory FFI.

mod archive;
mod geometry;
mod grid_slicer;
mod intrinsic;
mod normal_solver;
mod palette;
mod vision_decode;

use std::alloc::{alloc as std_alloc, dealloc as std_dealloc, Layout};
use std::slice;

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let layout = match Layout::from_size_align(len, 16) {
        Ok(l) => l,
        Err(_) => return std::ptr::null_mut(),
    };
    unsafe { std_alloc(layout) }
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 16) {
        unsafe { std_dealloc(ptr, layout) };
    }
}

/// Detect 12 (or cols * rows) clean cell rectangles in a contact sheet image.
/// `out_rects_ptr` must hold `cols * rows * 4` u32s: [x, y, w, h, ...].
#[no_mangle]
pub extern "C" fn detect_grid_rects(
    rgba_ptr: *const u8,
    width: usize,
    height: usize,
    cols: usize,
    rows: usize,
    out_rects_ptr: *mut u32,
) -> usize {
    if rgba_ptr.is_null() || out_rects_ptr.is_null() {
        return 0;
    }
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, width * height * 4) };
    let out = unsafe { slice::from_raw_parts_mut(out_rects_ptr, cols * rows * 4) };
    grid_slicer::detect_grid_rects(rgba, width, height, cols, rows, out)
}

/// Extract 4 harmonious OKLCH ambient theme RGB triplets (12 bytes):
/// [leftBg(3), rightBg(3), wordmarkTint(3), controlBg(3)].
#[no_mangle]
pub extern "C" fn extract_ambient_palette(
    rgba_ptr: *const u8,
    width: usize,
    height: usize,
    out_rgb_ptr: *mut u8,
) {
    if rgba_ptr.is_null() || out_rgb_ptr.is_null() {
        return;
    }
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, width * height * 4) };
    let out = unsafe { &mut *(out_rgb_ptr as *mut [u8; 12]) };
    palette::extract_ambient_palette(rgba, width, height, out);
}

/// Solve 3x3 homography mapping 4 normalized source points -> 4 destination points.
/// Writes 9 f32s to `out_h_ptr` (forward) and 9 f32s to `out_inv_h_ptr` (inverse). Returns 1 on success.
#[no_mangle]
pub extern "C" fn solve_homography(
    src_pts_ptr: *const f32,
    dst_pts_ptr: *const f32,
    out_h_ptr: *mut f32,
    out_inv_h_ptr: *mut f32,
) -> u32 {
    if src_pts_ptr.is_null() || dst_pts_ptr.is_null() || out_h_ptr.is_null() {
        return 0;
    }
    let s = unsafe { slice::from_raw_parts(src_pts_ptr, 8) };
    let d = unsafe { slice::from_raw_parts(dst_pts_ptr, 8) };
    let src = [
        (s[0] as f64, s[1] as f64),
        (s[2] as f64, s[3] as f64),
        (s[4] as f64, s[5] as f64),
        (s[6] as f64, s[7] as f64),
    ];
    let dst = [
        (d[0] as f64, d[1] as f64),
        (d[2] as f64, d[3] as f64),
        (d[4] as f64, d[5] as f64),
        (d[6] as f64, d[7] as f64),
    ];

    let h = match geometry::solve_homography_f64(&src, &dst) {
        Some(m) => m,
        None => return 0,
    };

    let out_h = unsafe { slice::from_raw_parts_mut(out_h_ptr, 9) };
    for i in 0..9 {
        out_h[i] = h[i] as f32;
    }

    if !out_inv_h_ptr.is_null() {
        if let Some(inv) = geometry::invert_3x3(&h) {
            let out_inv = unsafe { slice::from_raw_parts_mut(out_inv_h_ptr, 9) };
            for i in 0..9 {
                out_inv[i] = inv[i] as f32;
            }
        }
    }

    1
}

/// Decode RGB/Binary instance segmentation mask into surface metadata (16 f32s per surface)
/// and photo-aligned, edge-snapped compact label map.
#[no_mangle]
pub extern "C" fn decode_segmentation(
    mask_rgba_ptr: *const u8,
    guide_rgba_ptr: *const u8,
    has_guide: u32,
    width: usize,
    height: usize,
    max_surfaces: usize,
    out_surfaces_ptr: *mut f32,
    out_label_map_ptr: *mut u8,
) -> usize {
    if mask_rgba_ptr.is_null() || out_surfaces_ptr.is_null() || out_label_map_ptr.is_null() {
        return 0;
    }
    let mask_rgba = unsafe { slice::from_raw_parts(mask_rgba_ptr, width * height * 4) };
    let guide_rgba = if has_guide != 0 && !guide_rgba_ptr.is_null() {
        Some(unsafe { slice::from_raw_parts(guide_rgba_ptr, width * height * 4) })
    } else {
        None
    };
    let out_surfaces = unsafe { slice::from_raw_parts_mut(out_surfaces_ptr, max_surfaces * 16) };
    let out_labels = unsafe { slice::from_raw_parts_mut(out_label_map_ptr, width * height) };
    vision_decode::decode_segmentation(
        mask_rgba,
        guide_rgba,
        width,
        height,
        max_surfaces,
        out_surfaces,
        out_labels,
    )
}

/// Estimate per-surface 3D normals, centroids, and planarity scores (6 f32s per surface).
#[no_mangle]
pub extern "C" fn estimate_3d_faces_meta(
    normals_rgba_ptr: *const u8,
    label_map_ptr: *const u8,
    width: usize,
    height: usize,
    num_surfaces: usize,
    out_meta_ptr: *mut f32,
) {
    if normals_rgba_ptr.is_null() || label_map_ptr.is_null() || out_meta_ptr.is_null() {
        return;
    }
    let normals = unsafe { slice::from_raw_parts(normals_rgba_ptr, width * height * 4) };
    let labels = unsafe { slice::from_raw_parts(label_map_ptr, width * height) };
    let out = unsafe { slice::from_raw_parts_mut(out_meta_ptr, num_surfaces * 6) };
    vision_decode::estimate_3d_faces_meta(normals, labels, width, height, num_surfaces, out);
}

/// Refine an owned, one-byte-per-pixel coverage plane in place.
#[no_mangle]
pub extern "C" fn refine_surface_alpha(ptr: *mut u8, len: usize, width: usize) {
    if ptr.is_null() || width == 0 || len % width != 0 {
        return;
    }
    let alpha = unsafe { slice::from_raw_parts_mut(ptr, len) };
    intrinsic::refine_surface_alpha(alpha, width);
}

/// Fast edge-aware Guided Filter mask upsampler (2K mask -> 4K/8K pixel-locked alpha).
#[no_mangle]
pub extern "C" fn guided_upsample_alpha(
    guide_rgba_ptr: *const u8,
    gw: usize,
    gh: usize,
    low_label_ptr: *const u8,
    lw: usize,
    lh: usize,
    surface_id: u8,
    radius: usize,
    eps: f32,
    out_alpha_ptr: *mut u8,
) {
    if guide_rgba_ptr.is_null() || low_label_ptr.is_null() || out_alpha_ptr.is_null() {
        return;
    }
    let guide = unsafe { slice::from_raw_parts(guide_rgba_ptr, gw * gh * 4) };
    let low = unsafe { slice::from_raw_parts(low_label_ptr, lw * lh) };
    let out = unsafe { slice::from_raw_parts_mut(out_alpha_ptr, gw * gh) };
    intrinsic::guided_upsample_alpha(guide, gw, gh, low, lw, lh, surface_id, radius, eps, out);
}

/// Photo-anchored intrinsic separation into Multiply Shading (+ real master micro-texture)
/// and optical Specular Reflection / Glare layers.
#[no_mangle]
pub extern "C" fn decompose_intrinsic_layers(
    master_rgba_ptr: *const u8,
    has_master: u32,
    white_rgba_ptr: *const u8,
    black_rgba_ptr: *const u8,
    has_black: u32,
    mask_alpha_ptr: *const u8,
    width: usize,
    height: usize,
    out_shading_ptr: *mut u8,
    out_reflection_ptr: *mut u8,
) {
    if white_rgba_ptr.is_null()
        || mask_alpha_ptr.is_null()
        || out_shading_ptr.is_null()
        || out_reflection_ptr.is_null()
    {
        return;
    }
    let n = width * height;
    let master = if has_master != 0 && !master_rgba_ptr.is_null() {
        unsafe { slice::from_raw_parts(master_rgba_ptr, n * 4) }
    } else {
        &[]
    };
    let white = unsafe { slice::from_raw_parts(white_rgba_ptr, n * 4) };
    let black = if has_black != 0 && !black_rgba_ptr.is_null() {
        unsafe { slice::from_raw_parts(black_rgba_ptr, n * 4) }
    } else {
        &[]
    };
    let mask = unsafe { slice::from_raw_parts(mask_alpha_ptr, n) };
    let out_s = unsafe { slice::from_raw_parts_mut(out_shading_ptr, n * 4) };
    let out_r = unsafe { slice::from_raw_parts_mut(out_reflection_ptr, n * 4) };
    intrinsic::decompose_intrinsic_layers(
        master,
        has_master != 0,
        white,
        black,
        has_black != 0,
        mask,
        width,
        height,
        out_s,
        out_r,
    );
}

/// Build dense RG32F cylindrical UV field from camera-space surface normals + mask.
#[no_mangle]
pub extern "C" fn build_cylindrical_uv_field(
    normals_rgba_ptr: *const u8,
    has_normals: u32,
    mask_alpha_ptr: *const u8,
    width: usize,
    height: usize,
    out_uv_ptr: *mut f32,
    out_meta_ptr: *mut f32,
) {
    if mask_alpha_ptr.is_null() || out_uv_ptr.is_null() || out_meta_ptr.is_null() {
        return;
    }
    let n = width * height;
    let normals = if has_normals != 0 && !normals_rgba_ptr.is_null() {
        unsafe { slice::from_raw_parts(normals_rgba_ptr, n * 4) }
    } else {
        &[]
    };
    let mask = unsafe { slice::from_raw_parts(mask_alpha_ptr, n) };
    let out_uv = unsafe { slice::from_raw_parts_mut(out_uv_ptr, n * 2) };
    let out_meta = unsafe { &mut *(out_meta_ptr as *mut [f32; 4]) };
    normal_solver::build_cylindrical_uv_field(normals, mask, width, height, out_uv, out_meta);
}

/// Build dense RG32F irregular/organic UV warp field via Poisson normal integration + depth fusion.
#[no_mangle]
pub extern "C" fn build_irregular_uv_field(
    normals_rgba_ptr: *const u8,
    has_normals: u32,
    depth_rgba_ptr: *const u8,
    has_depth: u32,
    mask_alpha_ptr: *const u8,
    width: usize,
    height: usize,
    strength: f32,
    iterations: usize,
    out_uv_ptr: *mut f32,
) {
    if mask_alpha_ptr.is_null() || out_uv_ptr.is_null() {
        return;
    }
    let n = width * height;
    let normals = if has_normals != 0 && !normals_rgba_ptr.is_null() {
        unsafe { slice::from_raw_parts(normals_rgba_ptr, n * 4) }
    } else {
        &[]
    };
    let depth = if has_depth != 0 && !depth_rgba_ptr.is_null() {
        unsafe { slice::from_raw_parts(depth_rgba_ptr, n * 4) }
    } else {
        &[]
    };
    let mask = unsafe { slice::from_raw_parts(mask_alpha_ptr, n) };
    let out_uv = unsafe { slice::from_raw_parts_mut(out_uv_ptr, n * 2) };
    normal_solver::build_irregular_uv_field(
        normals,
        depth,
        has_depth != 0,
        mask,
        width,
        height,
        strength,
        iterations,
        out_uv,
    );
}

#[no_mangle]
pub extern "C" fn zip_measure_size(
    name_lens_ptr: *const u32,
    data_lens_ptr: *const u32,
    count: usize,
) -> usize {
    if name_lens_ptr.is_null() || data_lens_ptr.is_null() || count == 0 {
        return 22;
    }
    let nl = unsafe { slice::from_raw_parts(name_lens_ptr, count) };
    let dl = unsafe { slice::from_raw_parts(data_lens_ptr, count) };
    archive::zip_measure_size(nl, dl)
}

#[no_mangle]
pub extern "C" fn zip_store_encode(
    names_ptr: *const u8,
    names_total: usize,
    name_lens_ptr: *const u32,
    data_ptr: *const u8,
    data_total: usize,
    data_lens_ptr: *const u32,
    count: usize,
    out_buf_ptr: *mut u8,
    out_buf_len: usize,
) -> usize {
    if names_ptr.is_null()
        || name_lens_ptr.is_null()
        || data_ptr.is_null()
        || data_lens_ptr.is_null()
        || out_buf_ptr.is_null()
    {
        return 0;
    }
    let names = unsafe { slice::from_raw_parts(names_ptr, names_total) };
    let nl = unsafe { slice::from_raw_parts(name_lens_ptr, count) };
    let data = unsafe { slice::from_raw_parts(data_ptr, data_total) };
    let dl = unsafe { slice::from_raw_parts(data_lens_ptr, count) };
    let out = unsafe { slice::from_raw_parts_mut(out_buf_ptr, out_buf_len) };
    archive::zip_store_encode(names, nl, data, dl, out)
}

#[no_mangle]
pub extern "C" fn zip_store_parse_toc(
    zip_ptr: *const u8,
    zip_len: usize,
    out_entries_ptr: *mut u32,
    max_entries: usize,
) -> usize {
    if zip_ptr.is_null() || out_entries_ptr.is_null() || zip_len < 22 {
        return 0;
    }
    let zip = unsafe { slice::from_raw_parts(zip_ptr, zip_len) };
    let out = unsafe { slice::from_raw_parts_mut(out_entries_ptr, max_entries * 4) };
    archive::zip_store_parse_toc(zip, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_homography_roundtrip() {
        let src = [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)];
        let dst = [(0.2, 0.15), (0.85, 0.25), (0.78, 0.88), (0.12, 0.76)];
        let h = geometry::solve_homography_f64(&src, &dst).expect("homography");
        let inv = geometry::invert_3x3(&h).expect("inverse");

        for i in 0..4 {
            let (x, y) = src[i];
            let w = h[6] * x + h[7] * y + h[8];
            let u = (h[0] * x + h[1] * y + h[2]) / w;
            let v = (h[3] * x + h[4] * y + h[5]) / w;
            assert!((u - dst[i].0).abs() < 1e-6);
            assert!((v - dst[i].1).abs() < 1e-6);

            let wi = inv[6] * u + inv[7] * v + inv[8];
            let rx = (inv[0] * u + inv[1] * v + inv[2]) / wi;
            let ry = (inv[3] * u + inv[4] * v + inv[5]) / wi;
            assert!((rx - x).abs() < 1e-6);
            assert!((ry - y).abs() < 1e-6);
        }
    }

    #[test]
    fn test_grid_slicer_4x3() {
        let (w, h) = (400, 300);
        let mut rgba = vec![120u8; w * h * 4];
        // Draw crisp white divider lines at x = 100, 200, 300 and y = 100, 200
        for y in 0..h {
            for x in 0..w {
                let p = (y * w + x) * 4;
                if x == 100 || x == 200 || x == 300 || y == 100 || y == 200 {
                    rgba[p] = 255;
                    rgba[p + 1] = 255;
                    rgba[p + 2] = 255;
                } else {
                    rgba[p] = ((x * 7 + y * 13) % 180) as u8;
                    rgba[p + 1] = ((x * 11 + y * 5) % 180) as u8;
                    rgba[p + 2] = ((x * 3 + y * 17) % 180) as u8;
                }
                rgba[p + 3] = 255;
            }
        }
        let mut rects = [0u32; 48];
        let count = grid_slicer::detect_grid_rects(&rgba, w, h, 4, 3, &mut rects);
        assert_eq!(count, 12);
        // First tile should start near (2, 2) and have width ~96
        assert!(rects[0] <= 6);
        assert!(rects[2] >= 88 && rects[2] <= 100);
    }

    #[test]
    fn test_zip_mockup_roundtrip() {
        let names = b"manifest.jsonlayers/master.bin";
        let name_lens = [13u32, 17u32];
        let payload = b"{\"version\":1}\x01\x02\x03\x04\x05";
        let data_lens = [13u32, 5u32];

        let size = archive::zip_measure_size(&name_lens, &data_lens);
        let mut buf = vec![0u8; size];
        let written = archive::zip_store_encode(names, &name_lens, payload, &data_lens, &mut buf);
        assert_eq!(written, size);

        let mut toc = [0u32; 16];
        let entries = archive::zip_store_parse_toc(&buf, &mut toc);
        assert_eq!(entries, 2);
        let name0 = &buf[toc[0] as usize..(toc[0] + toc[1]) as usize];
        let data0 = &buf[toc[2] as usize..(toc[2] + toc[3]) as usize];
        assert_eq!(name0, b"manifest.json");
        assert_eq!(data0, b"{\"version\":1}");

        // A .mckp archive should parse identically with a PNG preview.
        let mut polyglot = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0xDE, 0xAD, 0xBE, 0xEF];
        polyglot.extend_from_slice(&buf);
        let mut toc2 = [0u32; 16];
        let entries2 = archive::zip_store_parse_toc(&polyglot, &mut toc2);
        assert_eq!(entries2, 2);
        assert_eq!(&polyglot[toc2[0] as usize..(toc2[0] + toc2[1]) as usize], b"manifest.json");
        assert_eq!(&polyglot[toc2[2] as usize..(toc2[2] + toc2[3]) as usize], b"{\"version\":1}");
    }

    #[test]
    fn test_edge_snap_and_circumscribed_quad() {
        // Simulate a 128x128 photo with a clean white screen rect at x=[30..98], y=[20..108]
        // on a dark bezel/background (20, 20, 20), where the AI mask stopped 8px short at the bottom (y=[20..100])!
        let (w, h) = (128, 128);
        let mut guide = vec![0u8; w * h * 4];
        let mut mask = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let p = (y * w + x) * 4;
                let in_photo_screen = x >= 30 && x <= 98 && y >= 20 && y <= 108;
                let in_short_mask = x >= 30 && x <= 98 && y >= 20 && y <= 100;
                if in_photo_screen {
                    guide[p] = 245;
                    guide[p + 1] = 245;
                    guide[p + 2] = 245;
                } else {
                    guide[p] = 25;
                    guide[p + 1] = 25;
                    guide[p + 2] = 25;
                }
                guide[p + 3] = 255;

                if in_short_mask {
                    mask[p] = 255;
                    mask[p + 1] = 255;
                    mask[p + 2] = 255;
                }
                mask[p + 3] = 255;
            }
        }

        let mut out_surfaces = [0.0f32; 16];
        let mut out_labels = vec![0u8; w * h];
        let count = vision_decode::decode_segmentation(
            &mask,
            Some(&guide),
            w,
            h,
            1,
            &mut out_surfaces,
            &mut out_labels,
        );
        assert_eq!(count, 1);
        // The 8px leftover white bottom strip (y=101..107) must be snapped cleanly into the mask!
        assert_eq!(out_labels[105 * w + 64], 1);
        // Must NOT leak past the dark bezel at y=111!
        assert_eq!(out_labels[111 * w + 64], 0);
        // Bottom corner Y must reach ~108/128 = 0.843
        assert!(out_surfaces[11] > 0.82);
    }

    #[test]
    fn test_grid_slicer_6x4() {
        let (w, h) = (600, 400);
        let rgba = vec![240u8; w * h * 4];
        let mut rects = vec![0u32; 24 * 4];
        grid_slicer::detect_grid_rects(&rgba, w, h, 6, 4, &mut rects);
        assert_eq!(rects.len(), 96);
        for cell in rects.chunks(4) { assert!(cell[2] > 80 && cell[2] <= 100); assert!(cell[3] > 80 && cell[3] <= 100); }
    }

    #[test]
    fn test_palette_extraction() {
        let (w, h) = (64, 64);
        let mut rgba = vec![0u8; w * h * 4];
        // Terracotta clay fill (#A84A28)
        for i in 0..(w * h) {
            rgba[i * 4] = 168;
            rgba[i * 4 + 1] = 74;
            rgba[i * 4 + 2] = 40;
            rgba[i * 4 + 3] = 255;
        }
        let mut out = [0u8; 12];
        palette::extract_ambient_palette(&rgba, w, h, &mut out);
        // Left panel should be darker than right panel and reddish-warm (R > G > B)
        assert!(out[0] > out[1] && out[1] > out[2]);
        assert!(out[3] > out[0]);
    }
}
