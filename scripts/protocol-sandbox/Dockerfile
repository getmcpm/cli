FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund && npm cache clean --force
RUN mkdir /evidence && chown 1000:1000 /evidence
COPY harness.mjs self-check.mjs peer.mjs run.mjs ./
COPY skills-verification.mjs skills-self-check.mjs skills-peer.mjs skills-oracle.json ./
COPY skills-fixtures ./skills-fixtures
COPY mcpm-SKILL.md ./
COPY fixtures ./fixtures
ENV HOME=/work/home TMPDIR=/work
USER 1000:1000
WORKDIR /work
CMD ["npm", "--prefix", "/app", "test"]
