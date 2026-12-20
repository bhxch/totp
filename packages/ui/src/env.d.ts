declare module '*.css'

declare module '*.wasm?url' {
  const src: string
  export default src
}

declare module '*.json?url' {
  const src: string
  export default src
}
