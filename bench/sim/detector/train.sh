#!/bin/sh
# Train the simulation detector from label.mjs captures, export it to ONNX for the server, and fit
# its distance constants. Needs a Python with ultralytics, onnx and onnxslim (see README.md).
#   PY=/path/to/python sh train.sh OUT_DIR TRAIN_CAPTURE... -- VAL_CAPTURE...
set -e
here=$(cd "$(dirname "$0")" && pwd)
PY=${PY:-python3}
out=$1; shift
mkdir -p "$out"
rm -rf "$out/ds"; mkdir -p "$out/ds"
args=""; split=train
for a in "$@"; do
	if [ "$a" = "--" ]; then split=val; continue; fi
	args="$args $a:$split"
done
"$PY" -I "$here/toyolo.py" "$out/ds" $args
EPOCHS=${EPOCHS:-10}; IMGSZ=${IMGSZ:-960}; BASE=${BASE:-yolo11n.pt}
(cd "$out" && "$PY" -c "
from ultralytics import YOLO
m = YOLO('$BASE')
m.train(data='$out/ds/data.yaml', imgsz=$IMGSZ, epochs=$EPOCHS, batch=8, device='mps', project='$out', name='train', exist_ok=True, workers=2, plots=False)
")
# Export at the training width, for a view shaped like Studio's (2.17:1), the height a multiple of 32
EH=$(( (IMGSZ * 46 / 100 + 31) / 32 * 32 ))
"$PY" -c "
from ultralytics import YOLO; import shutil
p = YOLO('$out/train/weights/best.pt').export(format='onnx', imgsz=($EH, $IMGSZ), simplify=True, opset=17)
shutil.copy(p, '$out/sim-detector.onnx')
"
(cd "$here" && "$PY" -I fit.py "$out/ds" "$out/sim-detector.onnx" $EH $IMGSZ)
