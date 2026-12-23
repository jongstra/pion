#!/bin/sh
# The first question of the real `pion setup`, in a config folder of its own.
D=$1; rm -r "$D/.pion/fresh"; mkdir -p "$D/.pion/fresh"
tmux -L pionpromo -f /dev/null new-session -d -s setup -x 66 -y 48 "cd '$D/code/shop' && env -i HOME='$D' USER=you SHELL=/bin/zsh TERM=xterm-256color COLORTERM=truecolor LANG=en_US.UTF-8 PATH='$PATH' PION_DIR=/Users/jongstra/Projects/pion PION_AGENT_DIR='$D/.pion/fresh' PION_AUTOSTART_LMS=0 /Users/jongstra/Projects/pion/bin/pion setup; sleep 60"
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do tmux -L pionpromo capture-pane -p -t setup | grep -q 'Choose 1-4' && break; sleep .2; done
tmux -L pionpromo capture-pane -e -p -t setup | python3 -c 'import json,sys; json.dump({"sent":0,"cols":66,"rows":48,"frames":[{"t":0,"screen":sys.stdin.read()}]},open("takes/setup.json","w"))'
tmux -L pionpromo kill-session -t setup
