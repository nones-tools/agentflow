# Bundled Montserrat

The AgentFlow console bundles the Montserrat variable WOFF2 subsets from the
original Google Fonts project:

- Source: https://github.com/google/fonts/tree/main/ofl/montserrat
- Files: `Montserrat-latin.woff2`, `Montserrat-cyrillic.woff2`
- License: SIL Open Font License 1.1, kept in [OFL.txt](OFL.txt)

The browser loads these files from the same loopback console through relative
`@font-face` URLs. There is no remote font request and no npm font dependency.
Only the bundled Latin and Cyrillic subsets are advertised; missing glyphs fall
back to the operating system font.
