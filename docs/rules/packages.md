---
paths:
  - "**/package.json"
  - "pnpm-lock.yaml"
  - "pnpm-workspace.yaml"
  - "docker-compose.dev.yml"
---

# Packages and dependencies

- A new workspace package needs its own `node_modules` volume in `docker-compose.dev.yml`,
  or the container will install dependencies into the bind-mounted checkout.
- `pnpm-lock.yaml` started as Catch's. Dependency names that contain "catch" (such as
  `@babel/plugin-transform-optional-catch-binding`) are real; do not rename them.
- Do not add a dependency on Catch's repository; the two release independently.
