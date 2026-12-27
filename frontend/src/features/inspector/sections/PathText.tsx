import { Fragment } from 'react'

const separators = {
  path: /(?<=[/\\])|(?=\.[^./\\]+$)/,
  filename: /(?<=[_/\\-])|(?=\.[^./\\]+$)/,
  field: /(?<=[_./-])|(?=\[)|(?<=[a-z])(?=[A-Z])/,
}

// Offer a wrap before breaking a word or its file extension. The text
// remains unchanged for assistive technology and native text selection.
export function PathText({ text, kind }: { text: string; kind: keyof typeof separators }) {
  return (
    <>
      {text.split(separators[kind]).map((part, index) => (
        <Fragment key={index}>{index > 0 && <wbr />}{part}</Fragment>
      ))}
    </>
  )
}
