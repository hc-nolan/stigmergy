/** The environment variables the fake systemctl reads. */
export const FAKE_SYSTEMCTL_ENV = {
  /** `1` turns the fake on; absent or anything else is a host without user systemd. */
  enabled: "FAKE_SYSTEMCTL",
  /** Path of a JSON-lines file to append `{argv, pid}` to on every call. */
  record: "FAKE_SYSTEMCTL_RECORD",
} as const;
