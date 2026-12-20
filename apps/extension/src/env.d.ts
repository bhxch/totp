declare module '*.css'

declare module '*.wasm?url' {
  const src: string
  export default src
}
