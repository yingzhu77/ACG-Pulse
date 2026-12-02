FROM diygod/rsshub:chromium-bundled@sha256:c72c582b6b478a42a2b679e8f6189d1c1d62bdc6c1356c6c9a93c76279583b49
USER node
# Verify the executable configured by this release with the same user as the service.
RUN node --env-file=/app/.env -e "require('node:child_process').execFileSync(process.env.CHROMIUM_EXECUTABLE_PATH, ['--version'], {stdio: 'inherit'})"
