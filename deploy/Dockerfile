# Mindcraft plus the Claude Code CLI, which the claude-code model provider
# calls for every LLM request. Built on top of the upstream image.
FROM mindcraft-base:local

RUN npm install -g @anthropic-ai/claude-code && npm cache clean --force

# Same UID as the host user, so files written to the bots/ mount stay editable.
USER node
ENV HOME=/home/node
