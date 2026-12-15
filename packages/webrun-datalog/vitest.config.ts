// Exported as a plain object, not via `defineConfig`, to match the other packages.
export default {
  test: {
    globals: true,
    environment: "node",
    include: ["tests/*.test.ts"],
  },
};
