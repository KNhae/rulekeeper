// Input checks for the clean app. Request values must be plain strings, so a
// JSON object such as {"$ne": null} can never reach a query as an operator.

function isText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function toDate(value) {
  if (!isText(value)) return null;
  const date = new Date(value);
  return isNaN(date.getTime()) ? null : date;
}

function isObjectId(value) {
  return typeof value === 'string' && /^[0-9a-fA-F]{24}$/.test(value);
}

module.exports = { isText, toDate, isObjectId };
