FROM public.ecr.aws/lambda/nodejs:24@sha256:96adcb45947f8e495f28ac5648a10ccdd4ecd75fa3e3b869cdfe3a12e97fd777 AS lambda-node
RUN dnf upgrade -y --releasever=2023.12.20261204 && dnf clean all

FROM lambda-node AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.aws-dev.json ./
COPY server ./server
RUN npx --no-install tsc --project tsconfig.aws-dev.json
RUN curl --fail --silent --show-error -o us-east-1.pem https://truststore.pki.rds.amazonaws.com/us-east-1/us-east-1-bundle.pem \
    && echo 'b1711d12bae51838581281e23b6cb97b1074016873b4dafc80ed14002462dd77  us-east-1.pem' | sha256sum -c
# Lambda disables require(ESM). Bundle Fastify's request helper and its cookie dependency as CommonJS.
RUN npx --no-install esbuild node_modules/light-my-request/index.js \
    --bundle --platform=node --format=cjs --target=node24 --legal-comments=inline \
    --outfile=/tmp/light-my-request.cjs \
    && npm prune --omit=dev --no-audit --no-fund \
    && mv /tmp/light-my-request.cjs node_modules/light-my-request/index.js \
    && node --no-experimental-require-module --no-experimental-detect-module -e 'require("light-my-request")'

FROM lambda-node AS application
COPY --from=build /build/package.json ${LAMBDA_TASK_ROOT}/package.json
COPY --from=build /build/node_modules ${LAMBDA_TASK_ROOT}/node_modules
COPY --from=build /build/dist/aws-dev ${LAMBDA_TASK_ROOT}/runtime
COPY --from=build /build/us-east-1.pem /opt/us-east-1.pem
COPY server/migrations ${LAMBDA_TASK_ROOT}/migrations
COPY dist/client/ ${LAMBDA_TASK_ROOT}/portal/
ENV MATRACA_RDS_CA_FILE=/opt/us-east-1.pem
CMD ["runtime/dev/entrypoints.api"]

FROM node:24-alpine3.24@sha256:199238858e367555d672fd76710f86c08a9209bca9d12913053979aa16eb8d3f AS decoder
WORKDIR /opt/matraca
RUN apk add --no-cache \
    busybox=1.37.0-r32 busybox-binsh=1.37.0-r32 ssl_client=1.37.0-r32 \
    libcrypto3=3.5.10-r0 libssl3=3.5.10-r0 zlib=1.4-r0 \
    ffmpeg=8.1.4-r0
COPY infra/media/verify.sh /usr/local/bin/verify-media
COPY infra/media/decode.sh /usr/local/bin/decode-media
RUN chmod 0555 /usr/local/bin/verify-media /usr/local/bin/decode-media && /usr/local/bin/verify-media
COPY --from=build /build/package.json ./package.json
COPY --from=build /build/node_modules/zod ./node_modules/zod
COPY --from=build /build/node_modules/mediabunny ./node_modules/mediabunny
COPY --from=build /build/dist/aws-dev/dev/decoder-entry.js ./runtime/dev/decoder-entry.js
COPY --from=build /build/dist/aws-dev/dev/decoder.js ./runtime/dev/decoder.js
COPY --from=build /build/dist/aws-dev/media ./runtime/media
USER 65534:65534
ENTRYPOINT ["node","/opt/matraca/runtime/dev/decoder-entry.js"]
