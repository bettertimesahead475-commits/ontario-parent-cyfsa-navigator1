/** The printed version of the analyzer's navy-and-gold section bar (see index.css). */
export function reportSectionPrintStyle(selector: string): string {
  return `
    ${selector} {
      background-color: #172554;
      color: #f9db81;
      border-bottom: 0;
      border-inline-start: 3px solid #d4af37;
      border-radius: 5px;
      padding: .42em .7em;
      break-after: avoid;
      page-break-after: avoid;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
  `;
}
