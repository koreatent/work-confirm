# PDF and PNG rendering dependencies

- `html2canvas.min.js` is html2canvas 1.4.1 from the npm package `html2canvas`.
- `jspdf.umd.min.js` is jsPDF 4.2.1 from the npm package `jspdf`. The preview loads it on demand.
- `../tns-korean.woff` is a Korean, Latin and punctuation subset of Noto Sans CJK KR Regular. The source is the Debian `fonts-noto-cjk` package. The font is served with the app so PDF rendering has Hangul glyphs even if a remote font service is unavailable. License terms are in `../tns-korean.LICENSE`.
