export const CLOTHING_SIZES = ["XS", "S", "M", "L", "XL", "XXL"];

export const CLOTHING_CATEGORIES = [
  "Tops",
  "Trousers",
  "Blazers & Outerwear",
  "Blazers",
  "Outerwear",
  "Dresses",
  "Shirts",
  "Skirts",
  "Bottoms",
  "Knitwear",
  "Jackets",
  "Coats",
  "Clothing",
  "Apparel",
];

export const isClothingCategory = (categoryName) => {
  if (!categoryName) return false;
  const normalized = String(categoryName).trim().toLowerCase();
  return CLOTHING_CATEGORIES.some((cat) => cat.toLowerCase() === normalized);
};

export const normalizeSizesArray = (sizesInput) => {
  const map = new Map();
  if (Array.isArray(sizesInput)) {
    for (const entry of sizesInput) {
      const size = String(entry?.size || "").trim().toUpperCase();
      if (CLOTHING_SIZES.includes(size)) {
        map.set(size, Math.max(0, Number(entry?.stock) || 0));
      }
    }
  }
  return CLOTHING_SIZES.map((size) => ({
    size,
    stock: map.get(size) ?? 0,
  }));
};
