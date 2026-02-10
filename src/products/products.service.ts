import { Injectable, NotFoundException, BadRequestException, Inject } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Product } from './product.entity';
import { Category } from './category.entity';
import { CreateProductDto, CreateCategoryDto } from './dto/create-product.dto';

@Injectable()
export class ProductsService {
  constructor(
    @InjectRepository(Product)
    private productsRepository: Repository<Product>,
    @InjectRepository(Category)
    private categoriesRepository: Repository<Category>,
    @Inject(CACHE_MANAGER)
    private cacheManager: Cache,
  ) {}

  async findAll(): Promise<Product[]> {
    return this.productsRepository.find({ relations: ['category'] });
  }

  async findOne(id: number): Promise<Product> {
    const product = await this.productsRepository.findOne({ 
      where: { id },
      relations: ['category'],
    });
    if (!product) {
      throw new NotFoundException(`Product #${id} not found`);
    }
    return product;
  }

  async create(createProductDto: CreateProductDto): Promise<Product> {
    const product = this.productsRepository.create(createProductDto);
    const saved = await this.productsRepository.save(product);
    await this.invalidateSearchCache();
    return saved;
  }

  async updateStock(id: number, quantity: number): Promise<Product> {
    const product = await this.findOne(id);
    product.stock = quantity;
    const saved = await this.productsRepository.save(product);
    await this.invalidateSearchCache();
    return saved;
  }

  async remove(id: number): Promise<void> {
    const product = await this.findOne(id);
    await this.productsRepository.remove(product);
    await this.invalidateSearchCache();
  }

  private readonly SEARCH_VERSION_KEY = 'product-search:version';
  private readonly SEARCH_CACHE_PREFIX = 'product-search:';
  private readonly SEARCH_CACHE_TTL_MS = 60000;

  private searchCacheKey(q: string, version: number): string {
    return `${this.SEARCH_CACHE_PREFIX}${version}:${(q || '').trim().toLowerCase()}`;
  }

  async invalidateSearchCache(): Promise<void> {
    const version = (await this.cacheManager.get<number>(this.SEARCH_VERSION_KEY)) ?? 0;
    await this.cacheManager.set(this.SEARCH_VERSION_KEY, version + 1, 86400000);
  }

  async searchProducts(query: string): Promise<Product[]> {
    const version = (await this.cacheManager.get<number>(this.SEARCH_VERSION_KEY)) ?? 0;
    const cacheKey = this.searchCacheKey(query, version);
    const cached = await this.cacheManager.get<Product[]>(cacheKey);
    if (cached) {
      return cached;
    }

    const products = await this.productsRepository.find();
    const q = (query || '').trim().toLowerCase();
    const results = products.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.description || '').toLowerCase().includes(q),
    );

    await this.cacheManager.set(cacheKey, results, this.SEARCH_CACHE_TTL_MS);
    return results;
  }

  async findAllCategories(): Promise<Category[]> {
    return this.categoriesRepository.find({ relations: ['parent', 'children'] });
  }

  async findCategory(id: number): Promise<Category> {
    const category = await this.categoriesRepository.findOne({
      where: { id },
      relations: ['parent', 'children', 'products'],
    });
    if (!category) {
      throw new NotFoundException(`Category #${id} not found`);
    }
    return category;
  }

  async createCategory(dto: CreateCategoryDto): Promise<Category> {
    const category = this.categoriesRepository.create(dto);
    return this.categoriesRepository.save(category);
  }

  private readonly MAX_CATEGORY_TREE_DEPTH = 100;

  async getCategoryTree(categoryId: number): Promise<any> {
    const category = await this.findCategory(categoryId);
    return this.buildCategoryTree(category, new Set(), 0);
  }

  private buildCategoryTree(category: Category, visited: Set<number>, depth: number): any {
    if (depth >= this.MAX_CATEGORY_TREE_DEPTH || visited.has(category.id)) {
      return { id: category.id, name: category.name, children: [] };
    }
    visited.add(category.id);

    const tree: any = {
      id: category.id,
      name: category.name,
      children: [],
    };

    if (category.parentId && category.parent) {
      tree.parent = this.buildCategoryTree(category.parent, new Set(visited), depth + 1);
    }

    if (category.children?.length) {
      tree.children = category.children.map((child) =>
        this.buildCategoryTree(child, new Set(visited), depth + 1),
      );
    }

    return tree;
  }

  async processProductBatch(productIds: number[]): Promise<{ success: boolean; processed: number }> {
    let processed = 0;
    const errors: string[] = [];

    for (const id of productIds) {
      try {
        const product = await this.findOne(id);
        product.updatedAt = new Date();
        await this.productsRepository.save(product);
        processed++;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        errors.push(`Product #${id}: ${msg}`);
      }
    }

    if (errors.length > 0) {
      throw new BadRequestException(
        `Batch processing completed with errors (${processed}/${productIds.length} processed): ${errors.join('; ')}`,
      );
    }

    return { success: true, processed };
  }
}
