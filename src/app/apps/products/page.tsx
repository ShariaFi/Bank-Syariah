import { getRequestExecutionContext } from "@/lib/context";
import { serializeBigInts } from "@/lib/money";
import { listProductGlMappingsWithValidation } from "@/modules/accounting/product-gl.service";
import {
  ProductStudioWorkbench,
  type ProductStudioWorkbenchState,
} from "./ProductStudioWorkbench";

export const dynamic = "force-dynamic";

export default async function ProductStudioPage() {
  let initialData: ProductStudioWorkbenchState = {
    tenantId: "default",
    epochId: "ep_001",
    officeId: "HO-001",
    actorId: "maker_omar",
    role: "MAKER",
    businessDate: "2026-01-15",
    dayStatus: "OPEN",
    allowNeutralComparisonMode: false,
    products: [],
    validations: {},
    glAccounts: [],
  };
  let initialError: string | null = null;

  try {
    const ctx = await getRequestExecutionContext();
    const { products, validations, glAccounts } =
      await listProductGlMappingsWithValidation(ctx);

    initialData = serializeBigInts({
      tenantId: ctx.tenantId,
      epochId: ctx.epochId,
      officeId: ctx.officeId,
      actorId: ctx.actorId,
      role: ctx.role,
      businessDate: ctx.businessDate,
      dayStatus: ctx.dayStatus,
      allowNeutralComparisonMode: ctx.allowNeutralComparisonMode,
      products,
      validations,
      glAccounts: glAccounts.map((g) => ({
        glCode: g.glCode,
        name: g.name,
        classification: g.classification,
        usage: g.usage,
        normalSide: g.normalSide,
        disabled: g.disabled,
        allowedAssets: g.allowedAssets,
      })),
    }) as ProductStudioWorkbenchState;
  } catch (err: unknown) {
    initialError =
      err instanceof Error
        ? err.message
        : "Unable to load Product GL Studio data from Firestore.";
  }

  return (
    <ProductStudioWorkbench
      key={`${initialData.epochId}:${initialData.actorId}:${initialData.officeId}`}
      initialData={initialData}
      initialError={initialError}
    />
  );
}
