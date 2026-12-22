const test = require("node:test");
const assert = require("node:assert");
const { isSensitive } = require("../sensitive");

test("hides files that usually hold secrets", () => {
  for (const path of [
    ".env", ".env.local", "api/.ENV", "prod.env", "certs/server.pem", "id_rsa", "home/.ssh/config",
    ".aws/credentials", ".npmrc", "secrets.yaml", "credentials.json", "infra/prod.tfvars", "win\\.env",
  ]) assert.ok(isSensitive(path), path);
});

test("shares ordinary source files", () => {
  for (const path of ["src/index.js", "environment.ts", "src/keyboard.js", "secretary.py", "docs/env.md"])
    assert.ok(!isSensitive(path), path);
});
