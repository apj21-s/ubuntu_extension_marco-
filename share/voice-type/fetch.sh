#!/bin/bash
# Resumable downloads for voice-typed (slow network).
V=$HOME/.local/share/voice-type
get() { for i in $(seq 30); do curl -sS -L -C - --retry 3 --speed-time 30 --speed-limit 1000 -o "$2" "$1" && return 0; sleep 3; done; return 1; }
P=https://files.pythonhosted.org/packages
get $P/2d/5c/62a25fc213679137a4ae8471c823f1c1643a7c79221d0d8f51a579e9ed34/ctranslate2-4.9.1-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl $V/wheels/ctranslate2-4.9.1-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl
get $P/e1/7f/9f1237feb894afa472ef834aa1fbfe4d6398f28dc7e86a1b418650204c36/av-19.0.2-cp312-abi3-manylinux_2_28_x86_64.whl $V/wheels/av-19.0.2-cp312-abi3-manylinux_2_28_x86_64.whl
UV_HTTP_TIMEOUT=120 uv pip install --python $V/venv/bin/python --find-links $V/wheels faster-whisper && echo ENGINE_OK
for m in base small; do
  mkdir -p $V/models/$m
  for f in config.json tokenizer.json vocabulary.txt model.bin; do
    get https://huggingface.co/Systran/faster-whisper-$m/resolve/main/$f $V/models/$m/$f
  done
  echo MODEL_OK $m
done
