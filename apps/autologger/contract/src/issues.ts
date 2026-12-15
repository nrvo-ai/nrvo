// Validation issues as `{ path, message }` with readable paths, shared by the server's error
// mapping and the web's local spec validation. Defined by the kernel (its wire types).

export { formatIssues, issuePath } from '@nrvo/kernel-pg/contract';
