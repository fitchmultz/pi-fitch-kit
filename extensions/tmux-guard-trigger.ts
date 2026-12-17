// Script runners can execute a local file without mentioning tmux on the command line.
export const FAST_TRIGGER_RE =
	/(?:tmux|pkill|killall|kill-ser|kill-ses|\b(?:bun|node|deno|tsx|python3?|sh|bash|zsh|dash|ksh|ruby|perl|eval|trap|env|exec|xargs)\b)/;
