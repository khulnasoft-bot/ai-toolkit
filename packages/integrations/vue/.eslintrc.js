module.exports = {
  root: true,
  extends: ['khulnasoft-ai'],
  overrides: [
    {
      // Vue SFCs: parse <script setup lang="ts"> blocks with the TS parser.
      files: ['**/*.vue'],
      parser: 'vue-eslint-parser',
      parserOptions: {
        parser: require.resolve('@typescript-eslint/parser'),
        extraFileExtensions: ['.vue'],
      },
      rules: {
        // Vue composables (use*) are not React hooks.
        'react-hooks/rules-of-hooks': 'off',
        'react-hooks/exhaustive-deps': 'off',
      },
    },
  ],
};
