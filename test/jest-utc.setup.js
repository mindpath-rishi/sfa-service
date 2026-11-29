// Tests run on UTC, like the server (src/core/config/timezone.ts). Set in the
// parent before workers start, so every worker inherits TZ=UTC.
module.exports = async () => {
  process.env.TZ = 'UTC';
};
