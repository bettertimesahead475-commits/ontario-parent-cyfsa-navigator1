import stampImage from "./reportStamp.jpg?inline";

export const reportStampImage = stampImage;

// A sized SVG keeps the raster artwork at exactly one inch in the page margin box.
const stampSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><image href="${stampImage}" width="96" height="96"/></svg>`;
const stampUrl = `data:image/svg+xml,${encodeURIComponent(stampSvg)}`;

export const reportStampPrintStyles = `
@media print {
  @page {
    margin-top: 1.4in;
    @top-left {
      content: url("${stampUrl}");
      text-align: left;
      vertical-align: middle;
    }
  }
}
`;
