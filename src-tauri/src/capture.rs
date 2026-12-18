use windows_sys::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BI_RGB, DIB_RGB_COLORS, SRCCOPY,
};

use crate::error::{AppError, AppResult};

/// 截屏目标矩形（物理像素，虚拟屏幕坐标）。几何由命令层在模式锁内
/// 从 overlay 所在显示器解析并冻结（修复 A07）：BitBlt 期间光标移动、
/// 或"光标屏 ≠ 画布屏"的 fallback 路径都不再影响取景。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CaptureRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// 单次截屏的像素预算上限（≈512MB @4bpp）：防御异常几何下的超大分配。
pub const MAX_CAPTURE_PIXELS: u64 = 128_000_000;

/// 校验并返回 32bpp 像素缓冲字节数（纯函数 seam，可单测）：
/// 零维度、算术溢出、超预算一律返回 None，调用方映射为 CaptureFailed。
pub fn validate_capture_size(width: u32, height: u32) -> Option<usize> {
    if width == 0 || height == 0 {
        return None;
    }
    let pixels = (width as u64) * (height as u64);
    if pixels > MAX_CAPTURE_PIXELS {
        return None;
    }
    let bytes = pixels.checked_mul(4)?;
    usize::try_from(bytes).ok()
}

/// 截取目标矩形的画面，编码为 PNG 的 base64 字符串。
///
/// 调用前提：overlay 窗口已隐藏（由命令层处理），确保截到纯净桌面底图。
pub fn capture_rect_png(rect: CaptureRect) -> AppResult<String> {
    #[cfg(target_os = "windows")]
    {
        imp::capture_rect_png(rect)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = rect;
        Err(AppError::UnsupportedPlatform)
    }
}

#[cfg(target_os = "windows")]
mod imp {
    use super::*;

    /// GDI 屏幕/内存 DC 的所有权包装：Drop 时释放，错误路径不再手工逐一清理。
    struct ScopedDc {
        hdc: windows_sys::Win32::Graphics::Gdi::HDC,
        is_screen: bool,
    }

    impl ScopedDc {
        /// GetDC(NULL)：整个虚拟屏幕的 DC
        fn screen() -> Option<Self> {
            let hdc = unsafe { GetDC(std::ptr::null_mut()) };
            if hdc.is_null() {
                return None;
            }
            Some(Self {
                hdc,
                is_screen: true,
            })
        }

        /// CreateCompatibleDC：与给定 DC 兼容的内存 DC
        fn compatible(hdc: windows_sys::Win32::Graphics::Gdi::HDC) -> Option<Self> {
            let mem = unsafe { CreateCompatibleDC(hdc) };
            if mem.is_null() {
                return None;
            }
            Some(Self {
                hdc: mem,
                is_screen: false,
            })
        }

        fn hdc(&self) -> windows_sys::Win32::Graphics::Gdi::HDC {
            self.hdc
        }
    }

    impl Drop for ScopedDc {
        fn drop(&mut self) {
            unsafe {
                if self.is_screen {
                    ReleaseDC(std::ptr::null_mut(), self.hdc);
                } else {
                    DeleteDC(self.hdc);
                }
            }
        }
    }

    /// 兼容位图的所有权包装：构造时选入内存 DC，Drop 时先恢复旧对象再
    /// DeleteObject（位图被选入 DC 时 DeleteObject 返回 0、句柄泄漏）。
    /// GetDIBits 前必须显式 deselect（MSDN 要求调用时位图不在任何 DC 中，
    /// 修复 A06 的 API 顺序违反）。
    struct ScopedBitmap {
        hdc_mem: windows_sys::Win32::Graphics::Gdi::HDC,
        hbmp: windows_sys::Win32::Graphics::Gdi::HBITMAP,
        old: windows_sys::Win32::Graphics::Gdi::HGDIOBJ,
        deselected: bool,
    }

    impl ScopedBitmap {
        fn compatible(
            hdc_screen: windows_sys::Win32::Graphics::Gdi::HDC,
            hdc_mem: windows_sys::Win32::Graphics::Gdi::HDC,
            width: u32,
            height: u32,
        ) -> Option<Self> {
            let hbmp = unsafe { CreateCompatibleBitmap(hdc_screen, width as i32, height as i32) };
            if hbmp.is_null() {
                return None;
            }
            let old = unsafe { SelectObject(hdc_mem, hbmp) };
            if old.is_null() {
                unsafe { DeleteObject(hbmp) };
                return None;
            }
            Some(Self {
                hdc_mem,
                hbmp,
                old,
                deselected: false,
            })
        }

        fn hbmp(&self) -> windows_sys::Win32::Graphics::Gdi::HBITMAP {
            self.hbmp
        }

        /// 把位图移出 DC（GetDIBits 前置条件）；返回是否发生了解除选择
        fn deselect(&mut self) -> bool {
            if self.deselected {
                return false;
            }
            unsafe { SelectObject(self.hdc_mem, self.old) };
            self.deselected = true;
            true
        }
    }

    impl Drop for ScopedBitmap {
        fn drop(&mut self) {
            self.deselect();
            unsafe { DeleteObject(self.hbmp) };
        }
    }

    /// 截取目标矩形的画面，编码为 PNG 的 base64 字符串。
    ///
    /// 调用前提：overlay 窗口已隐藏（由命令层处理），确保截到纯净桌面底图。
    pub fn capture_rect_png(rect: CaptureRect) -> AppResult<String> {
        // 预算校验：零维度/溢出/超预算一律 CaptureFailed
        validate_capture_size(rect.width, rect.height).ok_or(AppError::CaptureFailed)?;

        let pixels = capture_monitor(rect.x, rect.y, rect.width, rect.height)
            .ok_or(AppError::CaptureFailed)?;

        // BGRA → RGBA（PNG 需要）；GetDIBits 的 32bpp 第 4 字节（alpha）按文档是
        // 未定义值（常见为 0），必须强制置 0xFF，否则部分机器导出 PNG 整张透明
        let mut pixels = pixels;
        for px in pixels.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 0xFF;
        }

        let img = image::RgbaImage::from_raw(rect.width, rect.height, pixels)
            .ok_or(AppError::CaptureFailed)?;
        let mut cursor = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut cursor, image::ImageFormat::Png)
            .map_err(|_| AppError::CaptureFailed)?;

        use base64::Engine;
        Ok(base64::engine::general_purpose::STANDARD.encode(cursor.into_inner()))
    }

    /// 截取虚拟屏幕坐标 (x, y) 处 w×h 的 32bpp 像素（top-down，BGRA）。
    ///
    /// 屏幕 DC（GetDC(NULL)）覆盖整个虚拟屏幕，原点在主显示器左上角，
    /// 因此负坐标显示器也能用其虚拟坐标正确 BitBlt。GDI 对象由
    /// ScopedDc/ScopedBitmap 持有并在 Drop 时释放，任何错误早退路径都不泄漏。
    fn capture_monitor(x: i32, y: i32, w: u32, h: u32) -> Option<Vec<u8>> {
        let bytes_len = validate_capture_size(w, h)?;
        unsafe {
            let hdc_screen = ScopedDc::screen()?;
            let hdc_mem = ScopedDc::compatible(hdc_screen.hdc())?;
            let mut hbmp = ScopedBitmap::compatible(hdc_screen.hdc(), hdc_mem.hdc(), w, h)?;

            let copied = BitBlt(
                hdc_mem.hdc(),
                0,
                0,
                w as i32,
                h as i32,
                hdc_screen.hdc(),
                x,
                y,
                SRCCOPY,
            ) != 0;
            if !copied {
                return None;
            }

            // 关键顺序（修复 A06）：GetDIBits 调用时位图必须不在任何 DC 中选中——
            // 先恢复旧对象，再取数。
            hbmp.deselect();

            // 提取 32bpp 像素（top-down，BGRA）
            let mut bmi: BITMAPINFO = std::mem::zeroed();
            bmi.bmiHeader.biSize = std::mem::size_of_val(&bmi.bmiHeader) as u32;
            bmi.bmiHeader.biWidth = w as i32;
            bmi.bmiHeader.biHeight = -(h as i32);
            bmi.bmiHeader.biPlanes = 1;
            bmi.bmiHeader.biBitCount = 32;
            bmi.bmiHeader.biCompression = BI_RGB;

            let mut pixels = vec![0u8; bytes_len];
            let lines = GetDIBits(
                hdc_mem.hdc(),
                hbmp.hbmp(),
                0,
                h,
                pixels.as_mut_ptr() as _,
                &mut bmi,
                DIB_RGB_COLORS,
            );

            // GetDIBits 返回实际复制的扫描行数：必须等于 h，否则像素缓冲不完整
            //（对象已由 Drop 释放，只能丢弃本次结果）
            if lines != h as i32 {
                return None;
            }
            Some(pixels)
        }
    }
}
