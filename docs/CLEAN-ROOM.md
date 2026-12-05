# Clean room rules

CoD2-Web is MIT licensed. To keep it that way:

1. **No game files** are committed or published: no IWD, IWI, maps, models, menus, shaders or any other Activision asset,
   also not as test fixtures. Tests read a local game copy.
2. **No copied code** from projects under GPL, AGPL or without a license (for example engine reconstructions, map tools,
   asset importers, demo parsers). They may be read to understand a format, the code is written from scratch.
3. **Our own reverse engineering** is the primary source: the game executables, analysed with a disassembler. Every
   parser names the engine function it follows (for example `XModelReadSurface`, `XAnimLoadFile`).
4. **Permissive sources** (MIT, BSD, CC0) may be used with their notice kept, see [THIRD_PARTY.md](THIRD_PARTY.md).
5. **The original shader sources** from the mod tools may be read to learn the formulas. Our shaders are written from
   scratch in GLSL.
6. **Tables of numbers** the engine needs to read the game's own files and network data (the netfield tables, the
   wavelet Huffman tables, the byte directions) are extracted from the executables for interoperability, each with the
   tool that extracts it or a note of where it comes from (`tools/extract-*`); no code is extracted.
