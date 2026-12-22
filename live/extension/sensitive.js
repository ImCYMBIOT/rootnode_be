// Files that usually hold secrets. These are never streamed, even when open.
const SENSITIVE_NAMES = [
  /^\.env/,
  /\.env$/,
  /\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx|tfstate|tfvars)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)/,
  /^\.(npmrc|netrc|pypirc|pgpass|git-credentials|htpasswd)$/,
  /^(credentials|secrets?)(\.|$)/,
];
const SENSITIVE_FOLDERS = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker", ".git"]);

function isSensitive(relativePath) {
  const parts = relativePath.toLowerCase().split(/[\\/]/);
  const name = parts.pop();
  return parts.some((p) => SENSITIVE_FOLDERS.has(p)) || SENSITIVE_NAMES.some((re) => re.test(name));
}

module.exports = { isSensitive };
