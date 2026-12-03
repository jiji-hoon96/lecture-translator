#!/bin/bash
# 처음 한 번: python3 -m venv .venv && source .venv/bin/activate && pip install -r requirements.txt
cd "$(dirname "$0")"
source .venv/bin/activate 2>/dev/null
python stt_server.py "$@"
