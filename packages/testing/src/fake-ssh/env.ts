/** The environment variables the fake ssh reads. */
export const FAKE_SSH_ENV = {
  /** What `ssh -Q kex` reports, newline-separated. Default includes hybrid and classical exchanges. */
  kex: "FAKE_SSH_KEX",
  /** Path of a JSON-lines file to append `{argv, pid}` to on every tunnel start. */
  record: "FAKE_SSH_RECORD",
} as const;

/** What a fake ssh that knows modern OpenSSH prints for `ssh -Q kex`. */
export const FAKE_SSH_DEFAULT_KEX = [
  "mlkem768x25519-sha256",
  "mlkem768nistp256-sha256",
  "sntrup761x25519-sha512@openssh.com",
  "sntrup761x25519-sha512",
  "curve25519-sha256",
  "ecdh-sha2-nistp256",
].join("\n");
