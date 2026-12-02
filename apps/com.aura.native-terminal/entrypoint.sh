#!/bin/bash
# Aura raw-runtime entrypoint for com.aura.native-terminal: a dependency-free
# Node server answering the lifecycle contract and serving the notice page.
set -e
cd "/workspace/apps/${APP_ID:-com.aura.native-terminal}"
exec node server.js
