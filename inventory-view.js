// Display helpers also apply to existing browser backups without replacing user edits.
window.KITCHEN_DISPLAY = {
  categoryFor(item) {
    const category = item.category;
    if (category === "Herbs & spices") return "Spices & seasonings";
    if (["Eggs & dairy", "Dairy & alternatives"].includes(category))
      return "Dairy, eggs & alternatives";
    if (category === "Meat & protein") return "Meat & fish";
    if (category === "Oils & condiments")
      return /vinegar|\boil\b/i.test(item.name)
        ? "Oils & vinegars"
        : "Sauces & condiments";
    if (category === "Cans & jars") {
      if (/beans/i.test(item.name)) return "Beans & legumes";
      if (/tomato/i.test(item.name)) return "Canned vegetables";
      if (/soup/i.test(item.name)) return "Soups & broth";
      if (/tuna/i.test(item.name)) return "Meat & fish";
      if (/coconut milk/i.test(item.name)) return "Dairy, eggs & alternatives";
      if (/cream of coconut/i.test(item.name)) return "Baking";
      if (/sauce/i.test(item.name)) return "Sauces & condiments";
    }
    return category;
  },
  productFor(item) {
    if (!["clear", "confirmed"].includes(item.confidence)) return null;
    const catalog = window.KITCHEN_PRODUCT_PHOTOS || {};
    const matches = (p) => p && p.name === item.name && p.brand === item.brand;
    return (
      (matches(catalog[item.id])
        ? catalog[item.id]
        : Object.values(catalog).find(matches)) || null
    );
  },
  photoUrlFor(photoId, scanId = null) {
    if (Number.isInteger(photoId)) return `IMG_${photoId}.jpeg`;
    if (typeof photoId !== "string" || !/^upload-[a-f0-9-]{36}$/.test(photoId))
      return "";
    const photo = encodeURIComponent(photoId);
    return typeof scanId === "string" && /^[a-f0-9-]{36}$/.test(scanId)
      ? `/api/scans/${encodeURIComponent(scanId)}/photos/${photo}`
      : `/api/photos/${photo}`;
  },
};
