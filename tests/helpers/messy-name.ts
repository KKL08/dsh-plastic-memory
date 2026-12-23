import fc from 'fast-check'

/** 混入文件名禁用字符、空白和汉字，长度覆盖 40 字符的截断边界。 */
export const messyName = fc.oneof(
  fc.string({ maxLength: 80 }),
  fc
    .array(
      fc.constantFrom('a', 'B', '中', '文', '/', '\\', ':', '*', '?', '"', '<', '>', '|', ' ', '\t', '\n', '-', '.'),
      { maxLength: 80 },
    )
    .map(cs => cs.join('')),
)
