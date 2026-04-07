# Greenline Partner API Reference
Base URL: `https://integration.getgreenline.co`

## Authentication
All endpoints require the header:
```
x-api-key: YOUR_API_KEY
```

## URL Pattern Note
- V1 endpoints use `companies` (plural): `/api/v1/external/companies/{companyId}/...`
- V2 endpoints use `company` (singular): `/api/v2/external/company/{companyId}/...`

## Key Facts
- All monetary values are in **cents** (e.g. 500 = $5.00)
- `thc`/`cbd` top-level fields are **deprecated** — use `metaData.thc`/`metaData.cbd`
- `depositFee` values are **never taxed**
- Greenline caches: products 60s, inventory 60s, locations 10min

---

## Products V2 (Paginated) — What we use
```
GET /api/v2/external/company/{companyId}/location/{locationId}/products
```
- Permission: Can view POS listings
- Cache: 60 seconds
- Paginated with cursor

Response:
```typescript
{
  data: [{
    id: string
    name: string
    parentProductName: string | null
    parentProductId: string | null
    description: string | null
    sku: string | null
    barcode: string | null
    imageUrl: string | null
    price: number                   // cents
    categoryId: string | null
    categoryName: string | null
    parentCategoryId: string | null
    parentCategoryName: string | null
    supplierId: number | null
    supplierName: string | null
    salePrice: number | null        // cents
    salePriceEndUtc: string | null
    weight: number | null
    cannabisWeight: number | null
    cannabisVolume: number | null
    cbd: number | null              // DEPRECATED
    thc: number | null              // DEPRECATED
    metaData: {
      cbd?: string | null
      thc?: string | null
      unit?: string                 // "%", "mg", "ml", "mg/g", "mg/mL"
      showMaxMin?: string           // "true" or "false"
      minCBD?: string
      maxCBD?: string
      minTHC?: string
      maxTHC?: string
    }
    depositFee: number | null
    taxes: [{ name: string, taxId: number, percent: number }]
    tags: string[]
    strainType: string | null
    createDate: string
    updateDate: string
  }]
  pagination: { nextCursor: string | null, prevCursor: string | null }
}
```

---

## Inventory V2 (Paginated) — What we use
```
GET /api/v2/external/company/{companyId}/location/{locationId}/products/inventory
```
- Permission: Can view POS listings
- Cache: 60 seconds

Response:
```typescript
{
  data: [{
    productId: string
    locationId: number
    quantity: number
    updateDate: string
  }]
  pagination: { nextCursor: string | null, prevCursor: string | null }
}
```

**Known issue (2026-03-28):** Docs say `productId` but API actually returns `id`.
We use `id` for the join. Confirmed working — matches product.id correctly.

---

## Locations (Paginated)
```
GET /api/v1/external/companies/{companyId}/locations
```
- Permission: None
- Cache: 10 minutes

Response:
```typescript
{
  data: [{
    id: number
    name: string
    address: string
    province: string
    city: string
    postalCode: string
    timezone: string
    phoneNumber: string
    email: string
  }]
  pagination: { offset: number, limit: number }
}
```

---

## Categories
```
GET /api/v1/external/companies/{companyId}/categories
```
- Permission: None
- Cache: 60 seconds

Response:
```typescript
[{
  id: string
  companyId: number
  name: string
  description: string | null
  parentCategoryId: string | null
  colorHex: string | null
  listOrder: number | null
  complianceCategoryId: number | null
  categoryType: 'standard'
}]
```

---

## Tax IDs
| Tax | taxId | Percent |
|-----|-------|---------|
| GST | 1 | 5% |
| PST (BC) | 2 | 7% |
| HST (Ontario) | 3 | 13% |
| GST (Alberta) | 4 | 5% |
| PST (Saskatchewan) | 5 | 6% |
| PST (Manitoba) | 6 | 8% |
| HST | 8 | 15% |
| Vape PST (BC) | 17 | 20% |
| VPT (Saskatchewan) | 18 | 20% |
