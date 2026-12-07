export const estimateTokens = (text: string): number => {
  const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const otherChars = text.length - chineseChars;
  const wordCount = Math.ceil(otherChars / 5);
  return chineseChars + wordCount;
};
