#!/usr/bin/env python3
"""tile.py OUT COLS CELLW CELLH FILE... : tile images into one sheet with ffmpeg (no drawtext needed)."""
import subprocess, sys
out, cols, cw, ch = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
files = sys.argv[5:]
n = len(files)
cmd = ["ffmpeg", "-loglevel", "error", "-y"]
for f in files:
    cmd += ["-i", f]
parts = []
for i in range(n):
    parts.append(f"[{i}:v]scale={cw}:{ch}:force_original_aspect_ratio=decrease,pad={cw}:{ch}:(ow-iw)/2:(oh-ih)/2:color=0x202020[v{i}]")
layout = "|".join(f"{(i % cols) * (cw + 6)}_{(i // cols) * (ch + 6)}" for i in range(n))
if n == 1:
    fc = parts[0].replace("[v0]", "[o]")
else:
    fc = ";".join(parts) + ";" + "".join(f"[v{i}]" for i in range(n)) + f"xstack=inputs={n}:layout={layout}:fill=0x202020[o]"
cmd += ["-filter_complex", fc, "-map", "[o]", "-frames:v", "1", "-q:v", "3", out]
subprocess.run(cmd, check=True)
print(out)
