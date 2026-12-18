//! 导出/剪贴板 PNG payload 的统一校验与有界解码。
//!
//! 此前只限制 base64 长度（50MB），未验证 PNG 格式、未限制解码后的像素量；
//! 小体积压缩包可声明超大 IHDR 尺寸申请巨额位图内存（解压炸弹向量）。
//! 现在三条防线：base64 上限 → PNG 签名 + IHDR 尺寸预检（纯函数，可单测）
//! → 与导出画布策略一致的像素预算（9,000,000 px，同前端 MAX_CANVAS_PIXELS）。

use base64::Engine;

use crate::error::{AppError, AppResult};

/// base64 上限（≈37.5MB PNG）。4K 多屏全屏截图远小于此，仅拦截异常/恶意超大 payload。
pub const MAX_B64_LEN: usize = 50 * 1024 * 1024;

/// 解码后像素预算：与前端导出画布的 MAX_CANVAS_PIXELS 同源对齐。
/// 超预算的图片一律拒绝，而不是依赖解码器尽力而为的分配限额。
pub const MAX_EXPORT_PIXELS: u64 = 9_000_000;

const PNG_SIGNATURE: [u8; 8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

/// 解析 PNG 签名 + IHDR 宽高（纯函数 seam，可单测）。
/// 只读头部 24 字节，不解码像素：非法签名/截断/零尺寸一律拒绝。
pub fn png_header_dimensions(bytes: &[u8]) -> AppResult<(u32, u32)> {
    if bytes.len() < 24 || bytes[..8] != PNG_SIGNATURE || &bytes[12..16] != b"IHDR" {
        return Err(AppError::InvalidExportData);
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    if width == 0 || height == 0 {
        return Err(AppError::InvalidExportData);
    }
    Ok((width, height))
}

/// 校验 base64 PNG 并返回原始字节（不解码像素）。
/// 供 save_export 使用：导出只需写文件，像素预算由头部尺寸保证。
pub fn validate_png_b64(png_base64: &str) -> AppResult<(Vec<u8>, u32, u32)> {
    if png_base64.len() > MAX_B64_LEN {
        return Err(AppError::ExportTooLarge(MAX_B64_LEN));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(png_base64)
        .map_err(|_| AppError::InvalidExportData)?;
    let (width, height) = png_header_dimensions(&bytes)?;
    check_pixel_budget(width, height)?;
    Ok((bytes, width, height))
}

/// 校验并返回原始字节；调用方随后用 image 解码像素。
/// 解码后尺寸必须与 IHDR 一致（由调用方复核）。
pub fn decode_png_bounded(png_base64: &str) -> AppResult<(Vec<u8>, u32, u32)> {
    validate_png_b64(png_base64)
}

/// 像素预算检查（纯函数 seam，可单测）
fn check_pixel_budget(width: u32, height: u32) -> AppResult<()> {
    let pixels = (width as u64) * (height as u64);
    if pixels > MAX_EXPORT_PIXELS {
        return Err(AppError::ImageDimensionsTooLarge(width, height));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_header_rejects_garbage_and_truncation() {
        assert!(png_header_dimensions(b"").is_err());
        assert!(png_header_dimensions(b"not a png at all!").is_err());
        // 非 PNG 签名
        assert!(png_header_dimensions(&[0u8; 24]).is_err());
        // PNG 签名 + 截断
        let mut truncated = PNG_SIGNATURE.to_vec();
        truncated.extend_from_slice(&[0u8; 10]);
        assert!(png_header_dimensions(&truncated).is_err());
    }

    #[test]
    fn png_header_rejects_zero_dimensions() {
        let mut bytes = PNG_SIGNATURE.to_vec();
        bytes.extend_from_slice(b"\x00\x00\x00\x0dIHDR"); // chunk len + "IHDR"
        bytes.extend_from_slice(&0u32.to_be_bytes()); // width = 0
        bytes.extend_from_slice(&100u32.to_be_bytes());
        assert!(png_header_dimensions(&bytes).is_err());
    }

    #[test]
    fn png_header_reads_dimensions() {
        let mut bytes = PNG_SIGNATURE.to_vec();
        bytes.extend_from_slice(b"\x00\x00\x00\x0dIHDR");
        bytes.extend_from_slice(&1920u32.to_be_bytes());
        bytes.extend_from_slice(&1080u32.to_be_bytes());
        assert_eq!(png_header_dimensions(&bytes).unwrap(), (1920, 1080));
    }

    #[test]
    fn pixel_budget_rejects_bomb_dimensions() {
        assert!(check_pixel_budget(100_000, 100_000).is_err());
        assert!(check_pixel_budget(1920, 1080).is_ok());
        assert!(check_pixel_budget(4096, 2160).is_ok()); // ~8.8M < 9M
    }

    #[test]
    fn oversized_base64_is_rejected() {
        let huge = "A".repeat(MAX_B64_LEN + 1);
        assert!(matches!(
            validate_png_b64(&huge),
            Err(AppError::ExportTooLarge(_))
        ));
    }

    #[test]
    fn invalid_base64_is_rejected() {
        assert!(validate_png_b64("!!!not base64!!!").is_err());
    }
}
