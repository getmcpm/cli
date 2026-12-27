FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
COPY native /opt/claude
RUN chmod 0755 /opt/claude && mkdir /evidence && chown 1000:1000 /evidence
COPY plugin-lifecycle-run.mjs plugin-lifecycle-checks.mjs plugin-lifecycle-pins.json inputs.json /probe/
COPY plugin-lifecycle-marker.mjs /probe/marker.mjs
COPY plugin-lifecycle-fixtures /probe/plugin-lifecycle-fixtures
ENV HOME=/work/home TMPDIR=/work
USER 1000:1000
WORKDIR /work
CMD ["node", "/probe/plugin-lifecycle-run.mjs"]
