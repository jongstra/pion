#!/bin/sh
# The demo home, ready for recording.
set -eu
H=/Users/Shared/pion-demo; [ ! -e "$H" ]; mkdir "$H"; sh project.sh "$H"
printf 'API_TOKEN=stand-in\n' > "$H/code/shop/.env"
echo '{ "providers": { "local": { "baseUrl": "http://127.0.0.1:48731/v1" } } }' > "$H/.pion/agent/models.json"
echo '{ "local": { "type": "api_key", "key": "demo" } }' > "$H/.pion/agent/auth.json"; chmod 600 "$H/.pion/agent/auth.json"
echo '{ "defaultProvider": "local", "defaultModel": "your-model", "enabledModels": ["local/**"], "quietStartup": true }' > "$H/.pion/agent/settings.json"
