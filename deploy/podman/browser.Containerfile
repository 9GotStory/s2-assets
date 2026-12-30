# The Playwright runner: Microsoft's pinned image, which holds the browsers, plus the repository's
# Node and pnpm. scripts/ci/e2e.sh builds and runs it.
FROM mcr.microsoft.com/playwright:v1.63.0-noble

# pnpm fetches its own binary the first time it runs: here, so that no run of the image does (#395 retro).
ENV COREPACK_HOME=/usr/local/share/corepack
RUN curl -fsSL https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-x64.tar.gz | tar -xz --strip-components=1 -C /usr/local && \
    corepack enable && corepack prepare pnpm@12.9.1 --activate && \
    pnpm --version && \
    chmod -R 777 /usr/local/share/corepack
