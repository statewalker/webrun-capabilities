// The `workerd` npm package ships no types: its default export is the path of the binary.
declare module "workerd" {
  const binary: string;
  export default binary;
}
