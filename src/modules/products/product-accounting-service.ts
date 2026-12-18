import "server-only";

export {
  batchResolveProductGlsTx,
  listProductGlMappingsWithValidation,
  listProductMappingRevisions,
  loadProductGlMappingTx,
  resolveProductGl,
  resolveProductRule,
  seedDefaultProductMappings,
  upsertProductGlMappingTx,
  validateProductMappingAgainstCoa,
} from "@/modules/accounting/product-gl.service";

export { PRODUCT_GL_SEED } from "./product-seed";
export * from "./types";
