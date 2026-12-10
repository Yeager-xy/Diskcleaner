"""把一张图片转成 Windows 多尺寸 ICO，并顺带导出界面用的 favicon。

用法： python make-icon.py <源图片>

源图片任意尺寸，Pillow 能读的格式都行（png / jpg / webp）。
ICO 里塞 16/24/32/48/64/128/256 七个尺寸，Explorer、任务栏、快捷方式各取所需。
"""
import base64
import io
import os
import struct
import sys

from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
OUT_ICO = os.path.join(HERE, "app.ico")
OUT_FAVICON = os.path.join(HERE, "favicon.b64")
OUT_PREVIEW = os.path.join(HERE, "icon-preview.png")

SIZES = [16, 24, 32, 48, 64, 128, 256]


def load_source(path: str) -> Image.Image:
    img = Image.open(path)
    img.load()
    return img.convert("RGBA")


def rounded(img: Image.Image, size: int, radius_ratio: float = 0.18) -> Image.Image:
    """缩放到指定尺寸，并加圆角遮罩——Windows 11 的图标是圆角风格，方角会显得突兀。"""
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    scaled = img.resize((size, size), Image.LANCZOS)
    mask = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(mask)
    r = max(1, int(size * radius_ratio))
    d.rounded_rectangle([0, 0, size - 1, size - 1], radius=r, fill=255)
    out.paste(scaled, (0, 0), mask)
    return out


def write_ico(frames, path):
    """手写 ICO：每个尺寸存 PNG 数据（Vista 起支持），比 BMP 小很多。"""
    blobs = []
    for f in frames:
        buf = io.BytesIO()
        f.save(buf, format="PNG", optimize=True)
        blobs.append(buf.getvalue())

    count = len(blobs)
    header = struct.pack("<HHH", 0, 1, count)
    offset = 6 + 16 * count
    entries = b""
    for f, blob in zip(frames, blobs):
        w = 0 if f.width >= 256 else f.width
        h = 0 if f.height >= 256 else f.height
        entries += struct.pack("<BBBBHHII", w, h, 0, 0, 1, 32, len(blob), offset)
        offset += len(blob)

    with open(path, "wb") as fh:
        fh.write(header + entries + b"".join(blobs))


def main() -> int:
    if len(sys.argv) < 2:
        print('用法: python make-icon.py <源图片>' )
        return 2
    src = load_source(sys.argv[1])
    print(f"原图 {src.width}x{src.height}")

    frames = [rounded(src, s) for s in SIZES]
    write_ico(frames, OUT_ICO)

    # 界面里做 favicon 用的 32x32，转成 base64 直接内联进 HTML，避免多一个请求
    small = rounded(src, 32)
    buf = io.BytesIO()
    small.save(buf, format="PNG", optimize=True)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    with open(OUT_FAVICON, "w", encoding="ascii") as fh:
        fh.write(b64)

    # 拼一张预览，方便肉眼确认圆角与缩放效果
    preview = Image.new("RGBA", (sum(SIZES) + 10 * len(SIZES), 256), (32, 34, 40, 255))
    x = 5
    for s in SIZES:
        preview.paste(frames[SIZES.index(s)], (x, 128 - s // 2), frames[SIZES.index(s)])
        x += s + 10
    preview.save(OUT_PREVIEW)

    print(f"ICO   {os.path.getsize(OUT_ICO)} B")
    print(f"预览  {OUT_PREVIEW}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
