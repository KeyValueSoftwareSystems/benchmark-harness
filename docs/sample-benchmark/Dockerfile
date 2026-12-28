FROM ghcr.io/keyvalue/bench-agent-base:latest
COPY extension /app/extensions/sample
# Only the assets: challenge.yaml holds the answers and must not be in the image.
COPY challenges/secret-file/notes.txt /challenge/notes.txt
