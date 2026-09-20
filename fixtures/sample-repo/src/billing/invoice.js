export function totalInvoice(lines) {
  return lines.reduce((total, line) => total + line.amount, 0);
}
