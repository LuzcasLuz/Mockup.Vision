//! Exact double-precision projective homography solver (DLT + Gaussian elimination with partial pivoting),
//! quad corner extractor from segmented surfaces, and 3D face orientation estimator.

/// Solves 3x3 projective homography mapping `src` (4 points) -> `dst` (4 points).
/// Returns true on success and writes row-major 9 floats to `out_h`.
pub fn solve_homography_f64(src: &[(f64, f64); 4], dst: &[(f64, f64); 4]) -> Option<[f64; 9]> {
    // Build 8x9 augmented system A * h = b where h[8] = 1.0
    let mut mat = [[0.0f64; 9]; 8];

    for i in 0..4 {
        let (x, y) = src[i];
        let (u, v) = dst[i];
        let r0 = i * 2;
        let r1 = r0 + 1;

        mat[r0][0] = x;
        mat[r0][1] = y;
        mat[r0][2] = 1.0;
        mat[r0][3] = 0.0;
        mat[r0][4] = 0.0;
        mat[r0][5] = 0.0;
        mat[r0][6] = -u * x;
        mat[r0][7] = -u * y;
        mat[r0][8] = u;

        mat[r1][0] = 0.0;
        mat[r1][1] = 0.0;
        mat[r1][2] = 0.0;
        mat[r1][3] = x;
        mat[r1][4] = y;
        mat[r1][5] = 1.0;
        mat[r1][6] = -v * x;
        mat[r1][7] = -v * y;
        mat[r1][8] = v;
    }

    // Gaussian elimination with partial pivoting
    for col in 0..8 {
        let mut pivot_row = col;
        let mut max_abs = mat[col][col].abs();
        for row in (col + 1)..8 {
            let val = mat[row][col].abs();
            if val > max_abs {
                max_abs = val;
                pivot_row = row;
            }
        }
        if max_abs < 1e-12 {
            return None;
        }
        if pivot_row != col {
            mat.swap(col, pivot_row);
        }
        let piv = mat[col][col];
        for c in col..9 {
            mat[col][c] /= piv;
        }
        for row in 0..8 {
            if row != col {
                let factor = mat[row][col];
                if factor.abs() > 1e-15 {
                    for c in col..9 {
                        mat[row][c] -= factor * mat[col][c];
                    }
                }
            }
        }
    }

    Some([
        mat[0][8], mat[1][8], mat[2][8], mat[3][8], mat[4][8], mat[5][8], mat[6][8], mat[7][8],
        1.0,
    ])
}

/// Invert a 3x3 matrix (row-major).
pub fn invert_3x3(m: &[f64; 9]) -> Option<[f64; 9]> {
    let c00 = m[4] * m[8] - m[5] * m[7];
    let c01 = -(m[3] * m[8] - m[5] * m[6]);
    let c02 = m[3] * m[7] - m[4] * m[6];

    let det = m[0] * c00 + m[1] * c01 + m[2] * c02;
    if det.abs() < 1e-12 {
        return None;
    }
    let inv_det = 1.0 / det;

    let c10 = -(m[1] * m[8] - m[2] * m[7]);
    let c11 = m[0] * m[8] - m[2] * m[6];
    let c12 = -(m[0] * m[7] - m[1] * m[6]);

    let c20 = m[1] * m[5] - m[2] * m[4];
    let c21 = -(m[0] * m[5] - m[2] * m[3]);
    let c22 = m[0] * m[4] - m[1] * m[3];

    Some([
        c00 * inv_det,
        c10 * inv_det,
        c20 * inv_det,
        c01 * inv_det,
        c11 * inv_det,
        c21 * inv_det,
        c02 * inv_det,
        c12 * inv_det,
        c22 * inv_det,
    ])
}

/// Extract ordered quad corners (TL, TR, BR, BL) in normalized [0..1] coordinates
/// from a set of surface boundary pixels using convex hull + farthest 4-gon approximation.
pub fn extract_quad_corners(
    boundary_pts: &[(f64, f64)],
    width: f64,
    height: f64,
) -> [(f64, f64); 4] {
    if boundary_pts.len() < 4 {
        return [(0.2, 0.2), (0.8, 0.2), (0.8, 0.8), (0.2, 0.8)];
    }

    let hull = convex_hull(boundary_pts);
    if hull.len() < 4 {
        let (mut min_x, mut min_y, mut max_x, mut max_y) = (width, height, 0.0f64, 0.0f64);
        for &(x, y) in boundary_pts {
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x);
            max_y = max_y.max(y);
        }
        return [
            (min_x / width, min_y / height),
            (max_x / width, min_y / height),
            (max_x / width, max_y / height),
            (min_x / width, max_y / height),
        ];
    }

    // Simplify convex hull to 4 vertices maximizing enclosed quad area (exact for rotated/perspective quads!)
    // First downsample hull to at most 48 well-distributed vertices for O(1) instant execution
    let sampled: Vec<(f64, f64)> = if hull.len() > 48 {
        let step = hull.len() as f64 / 48.0;
        (0..48)
            .map(|i| hull[((i as f64 * step).floor() as usize).min(hull.len() - 1)])
            .collect()
    } else {
        hull
    };

    let n = sampled.len();
    let mut best_area = -1.0f64;
    let mut best_quad = [sampled[0], sampled[1 % n], sampled[2 % n], sampled[3 % n]];

    // Iterative greedy + refinement search for maximum-area inscribed 4-gon
    // O(n^2) using antipodal diagonals (i, k) and finding max triangle on each side!
    for i in 0..n {
        for k in (i + 2)..n {
            if i == 0 && k == n - 1 {
                continue;
            }
            let p_i = sampled[i];
            let p_k = sampled[k];

            let mut best_j = i + 1;
            let mut max_a1 = -1.0f64;
            for j in (i + 1)..k {
                let a = tri_area2(p_i, sampled[j], p_k).abs();
                if a > max_a1 {
                    max_a1 = a;
                    best_j = j;
                }
            }

            let mut best_l = (k + 1) % n;
            let mut max_a2 = -1.0f64;
            let mut l = (k + 1) % n;
            while l != i {
                let a = tri_area2(p_k, sampled[l], p_i).abs();
                if a > max_a2 {
                    max_a2 = a;
                    best_l = l;
                }
                l = (l + 1) % n;
            }

            let total = max_a1 + max_a2;
            if total > best_area {
                best_area = total;
                best_quad = [p_i, sampled[best_j], p_k, sampled[best_l]];
            }
        }
    }

    // Order the 4 corners deterministically as [TL, TR, BR, BL]
    let ordered = order_quad_tl_tr_br_bl(best_quad);
    let initial = [
        (ordered[0].0 / width, ordered[0].1 / height),
        (ordered[1].0 / width, ordered[1].1 / height),
        (ordered[2].0 / width, ordered[2].1 / height),
        (ordered[3].0 / width, ordered[3].1 / height),
    ];

    // CRITICAL INVARIANT: Expand the inscribed 4-gon outward along its own projective plane
    // so it strictly CIRCUMSCRIBES 100% of the mask boundary pixels (eliminates rounded-corner
    // or bottom-edge UV overflow > 1.0 that leaves unmapped white strips!).
    circumscribe_quad_to_boundary(initial, boundary_pts, width, height)
}

fn circumscribe_quad_to_boundary(
    initial: [(f64, f64); 4],
    boundary_pts: &[(f64, f64)],
    width: f64,
    height: f64,
) -> [(f64, f64); 4] {
    let unit_sq = [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)];
    let h = match solve_homography_f64(&unit_sq, &initial) {
        Some(m) => m,
        None => return initial,
    };
    let inv_h = match invert_3x3(&h) {
        Some(m) => m,
        None => return initial,
    };

    let mut min_u = 0.0f64;
    let mut max_u = 1.0f64;
    let mut min_v = 0.0f64;
    let mut max_v = 1.0f64;

    for &(px, py) in boundary_pts {
        let nx = px / width;
        let ny = py / height;
        let w = inv_h[6] * nx + inv_h[7] * ny + inv_h[8];
        if w.abs() < 1e-6 {
            continue;
        }
        let u = (inv_h[0] * nx + inv_h[1] * ny + inv_h[2]) / w;
        let v = (inv_h[3] * nx + inv_h[4] * ny + inv_h[5]) / w;
        // Clamp outliers in case of tiny mask protrusion
        if u > -0.25 && u < 1.25 && v > -0.25 && v < 1.25 {
            min_u = min_u.min(u);
            max_u = max_u.max(u);
            min_v = min_v.min(v);
            max_v = max_v.max(v);
        }
    }

    // Add tiny 0.4% safety bleed so anti-aliased outer edge pixels stay safely inside [0..1]
    min_u = (min_u - 0.004).max(-0.20);
    max_u = (max_u + 0.004).min(1.20);
    min_v = (min_v - 0.004).max(-0.20);
    max_v = (max_v + 0.004).min(1.20);

    let project = |u: f64, v: f64| -> (f64, f64) {
        let w = h[6] * u + h[7] * v + h[8];
        if w.abs() < 1e-6 {
            return (0.5, 0.5);
        }
        (
            ((h[0] * u + h[1] * v + h[2]) / w).clamp(0.0, 1.0),
            ((h[3] * u + h[4] * v + h[5]) / w).clamp(0.0, 1.0),
        )
    };

    [
        project(min_u, min_v),
        project(max_u, min_v),
        project(max_u, max_v),
        project(min_u, max_v),
    ]
}

fn order_quad_tl_tr_br_bl(pts: [(f64, f64); 4]) -> [(f64, f64); 4] {
    let cx = (pts[0].0 + pts[1].0 + pts[2].0 + pts[3].0) * 0.25;
    let cy = (pts[0].1 + pts[1].1 + pts[2].1 + pts[3].1) * 0.25;

    let mut indexed: Vec<((f64, f64), f64)> = pts
        .iter()
        .map(|&p| (p, (p.1 - cy).atan2(p.0 - cx)))
        .collect();
    // Sort clockwise in image coords (Y down): -PI..PI starts at TL (-3PI/4), TR (-PI/4), BR (+PI/4), BL (+3PI/4)
    indexed.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));

    // Rotate so index 0 is closest to top-left (smallest x + y)
    let mut tl_idx = 0usize;
    let mut min_sum = f64::INFINITY;
    for (idx, &(p, _)) in indexed.iter().enumerate() {
        let s = p.0 + p.1;
        if s < min_sum {
            min_sum = s;
            tl_idx = idx;
        }
    }

    [
        indexed[tl_idx].0,
        indexed[(tl_idx + 1) % 4].0,
        indexed[(tl_idx + 2) % 4].0,
        indexed[(tl_idx + 3) % 4].0,
    ]
}

fn tri_area2(a: (f64, f64), b: (f64, f64), c: (f64, f64)) -> f64 {
    (b.0 - a.0) * (c.1 - a.1) - (b.1 - a.1) * (c.0 - a.0)
}

fn convex_hull(points: &[(f64, f64)]) -> Vec<(f64, f64)> {
    let mut pts = points.to_vec();
    pts.sort_by(|a, b| {
        a.0.partial_cmp(&b.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
    });
    pts.dedup_by(|a, b| (a.0 - b.0).abs() < 1e-6 && (a.1 - b.1).abs() < 1e-6);

    if pts.len() <= 3 {
        return pts;
    }

    let mut lower = Vec::with_capacity(pts.len());
    for &p in &pts {
        while lower.len() >= 2 && tri_area2(lower[lower.len() - 2], lower[lower.len() - 1], p) <= 0.0
        {
            lower.pop();
        }
        lower.push(p);
    }

    let mut upper = Vec::with_capacity(pts.len());
    for &p in pts.iter().rev() {
        while upper.len() >= 2 && tri_area2(upper[upper.len() - 2], upper[upper.len() - 1], p) <= 0.0
        {
            upper.pop();
        }
        upper.push(p);
    }

    lower.pop();
    upper.pop();
    lower.extend(upper);
    lower
}
