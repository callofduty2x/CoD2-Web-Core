# Wavelet tables

`packages/formats/src/images/wavelet-tables.ts` holds the three Huffman tables of the wavelet image decoder
(`_waveletDecodeAlpha`, `_waveletDecodeRedGreen`, `_waveletDecodeBlue`) as base64.

They were read from the data of the game's Mac 1.3 executable, a memory dump of the three symbols above: 3 x 4096
entries. Each entry is a
little-endian int16 symbol (0x8000 = escape) and an int16 code length. The decoder indexes them with the next 12 bits
of the bit stream, see `Wavelet_DecompressLevel`.
