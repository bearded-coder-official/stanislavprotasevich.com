#!/bin/bash
# The web versions of a work's media, beside the delivered files (which stay):
#   film.webm, film.v.webm   VP9 two-pass constrained quality (crf 31, capped at 70% of the H.264 rate), Opus 160k,
#                            BT.709 tags as in the source; 4 threads, niced: the machine is shared
#   <name>.webp, <name>.half.webp   every poster as WebP, whole and at half size
#   <name>.480.webp                 and 480 wide, for the index's thumbnails on a phone
#
#   tools/encode-webm.sh <work> [<work>...]      (run from the repository root; skips what exists)
set -eu
for w in "$@"; do
  d=media/$w
  for c in film film.v; do
    in=$d/$c.mp4 out=$d/$c.webm tmp=$d/.$c.tmp.webm
    [ -f "$in" ] && [ ! -s "$out" ] || continue
    fps=$(ffprobe -v error -select_streams v:0 -show_entries stream=r_frame_rate -of csv=p=0 "$in" | awk -F/ '{printf "%d", $1/$2+0.5}')
    br=$(ffprobe -v error -select_streams v:0 -show_entries stream=bit_rate -of csv=p=0 "$in")
    trc=$(ffprobe -v error -select_streams v:0 -show_entries stream=color_transfer -of csv=p=0 "$in")
    v=(-c:v libvpx-vp9 -pix_fmt yuv420p -crf 31 -b:v $((br * 7 / 10 / 1000))k -g $((fps * 2)) -row-mt 1 -threads 4
      -tile-columns 2 -auto-alt-ref 1 -lag-in-frames 25
      -color_primaries bt709 -color_trc "${trc:-bt709}" -colorspace bt709 -color_range tv)
    log=$(mktemp -d)/pass
    nice -n 10 ffmpeg -hide_banner -loglevel error -y -i "$in" "${v[@]}" -pass 1 -passlogfile "$log" -deadline good -cpu-used 4 -an -f null /dev/null
    nice -n 10 ffmpeg -hide_banner -loglevel error -y -i "$in" "${v[@]}" -pass 2 -passlogfile "$log" -deadline good -cpu-used 2 \
      -c:a libopus -b:a 160k -map_metadata -1 -f webm "$tmp"
    mv "$tmp" "$out"
    echo "$out $(stat -f %z "$out" 2>/dev/null || stat -c %s "$out")"
  done
  for f in "$d"/*.jpg; do
    b=${f%.jpg}
    [ -s "$b.480.webp" ] || cwebp -quiet -q 78 -m 6 -sharp_yuv -metadata none -resize 480 0 "$f" -o "$b.480.webp"
    [ -s "$b.webp" ] && [ -s "$b.half.webp" ] && continue
    read -r pw ph < <(ffprobe -v error -show_entries stream=width,height -of csv=p=0:s=' ' "$f")
    cwebp -quiet -q 78 -m 6 -sharp_yuv -metadata none "$f" -o "$b.webp"
    cwebp -quiet -q 78 -m 6 -sharp_yuv -metadata none -resize $((pw / 2)) $((ph / 2)) "$f" -o "$b.half.webp"
  done
done
