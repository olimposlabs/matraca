#!/bin/sh
set -eu
case "$(apk --print-arch)" in
  aarch64) expected=285afe83b4a37c669e99f0fb60ebf7093ebcd308f37afa6e4d01cc6fe72e636f ;;
  x86_64) expected=b90ea9ba263a1dbd0fabe69d8987dc8684e8b7cf6e25072afc7e67fb1e18a543 ;;
  *) exit 1 ;;
esac
echo "$expected  /usr/bin/ffmpeg" | sha256sum -c >/dev/null
ffmpeg -version | grep -q '^ffmpeg version 8\.1\.4 '
if [ "${1:-}" = runtime ]; then
  [ "$(id -u)" -eq 65534 ]
  [ -z "${MATRACA_MEDIA_TEST_MARKER:-}" ]
  [ "$(wc -l < /proc/net/route)" -eq 1 ]
  awk '$2=="/" && $4 ~ /^ro(,|$)/ { found=1 } END { exit !found }' /proc/mounts
fi
printf '%s\n' 'FFmpeg 8.1.4 verificado'
