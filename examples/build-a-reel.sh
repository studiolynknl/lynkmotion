#!/usr/bin/env bash
# From a raw talking-head video to a captioned, tightened and exported reel, using only the CLI.
# This is the same loop an agent runs: read the context, apply ops, look at the result, export.
#
#   examples/build-a-reel.sh <video.mp4> [project-dir]
set -euo pipefail

VIDEO=${1:?usage: examples/build-a-reel.sh <video.mp4> [project-dir]}
PROJECT=${2:-my-reel}
HERE=$(cd "$(dirname "$0")" && pwd)
lynk() { node "$HERE/../apps/cli/bin/lynk.mjs" "$@"; }

lynk init "$PROJECT" --name "My reel"

# Import: probes and analyses the video (silences, scene changes, loudness, proxy).
MEDIA=$(lynk import "$PROJECT" "$VIDEO" --json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8"))[0].id')
lynk transcribe "$PROJECT" "$MEDIA"

# Put the video on the bottom track.
MAIN=$(lynk project "$PROJECT" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).tracks[0].id')
lynk ops "$PROJECT" "[{\"op\":\"clip.add\",\"trackId\":\"$MAIN\",\"clip\":{\"type\":\"video\",\"mediaId\":\"$MEDIA\"}}]"

# Cut the silences and add captions, then a progress bar and a call to action.
lynk ops "$PROJECT" --file "$HERE/ops/01-tighten-and-caption.json"
lynk ops "$PROJECT" --file "$HERE/ops/02-graphics.json"

# What an agent reads before deciding on the next edit, and what it looks at to check its work.
lynk context "$PROJECT"
lynk sheet "$PROJECT" -o "$PROJECT/exports/review.png"

lynk export "$PROJECT" --preset tiktok
