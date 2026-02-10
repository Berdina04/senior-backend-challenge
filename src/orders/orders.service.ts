import { Injectable, NotFoundException, BadRequestException, ServiceUnavailableException, Inject } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Order, OrderStatus } from './order.entity';
import { OrderItem } from './order-item.entity';
import { CreateOrderDto } from './dto/create-order.dto';
import { UsersService } from '../users/users.service';
import { ProductsService } from '../products/products.service';
import { Product } from '../products/product.entity';

const PAYMENT_MAX_RETRIES = 5;
const PAYMENT_RETRY_DELAY_MS = 100;

const paymentService = {
  async processPayment(orderId: number, amount: number): Promise<{ success: boolean; transactionId: string }> {
    await new Promise(resolve => setTimeout(resolve, PAYMENT_RETRY_DELAY_MS));

    if (Math.random() < 0.1) {
      throw new Error('Payment service unavailable');
    }

    return { success: true, transactionId: `TXN-${Date.now()}` };
  }
};

@Injectable()
export class OrdersService {
  constructor(
    @InjectRepository(Order)
    private ordersRepository: Repository<Order>,
    @InjectRepository(OrderItem)
    private orderItemsRepository: Repository<OrderItem>,
    @InjectRepository(Product)
    private productsRepository: Repository<Product>,
    private usersService: UsersService,
    private productsService: ProductsService,
    @Inject(CACHE_MANAGER)
    private cacheManager: Cache,
  ) {}

  async findAll(): Promise<Order[]> {
    return this.ordersRepository.find({ 
      relations: ['user', 'items', 'items.product'] 
    });
  }

  async findOne(id: number): Promise<Order> {
    const order = await this.ordersRepository.findOne({ 
      where: { id },
      relations: ['user', 'items', 'items.product'],
    });
    if (!order) {
      throw new NotFoundException(`Order #${id} not found`);
    }
    return order;
  }

  async findByUser(userId: number): Promise<Order[]> {
    return this.ordersRepository.find({ 
      where: { userId },
      relations: ['items', 'items.product'],
    });
  }

  async create(createOrderDto: CreateOrderDto): Promise<Order> {
    await this.usersService.findOne(createOrderDto.userId);

    return this.ordersRepository.manager.transaction(async (manager) => {
      const orderRepo = manager.getRepository(Order);
      const itemRepo = manager.getRepository(OrderItem);
      const productRepo = manager.getRepository(Product);

      const order = orderRepo.create({
        userId: createOrderDto.userId,
        status: OrderStatus.PENDING,
      });
      const savedOrder = await orderRepo.save(order);

      let total = 0;
      for (const itemDto of createOrderDto.items) {
        const product = await productRepo.findOne({
          where: { id: itemDto.productId },
          relations: ['category'],
        });
        if (!product) {
          throw new NotFoundException(`Product #${itemDto.productId} not found`);
        }
        const stock = Number(product.stock);
        if (stock < itemDto.quantity) {
          throw new BadRequestException(`Not enough stock for ${product.name}`);
        }

        const orderItem = itemRepo.create({
          orderId: savedOrder.id,
          productId: product.id,
          quantity: itemDto.quantity,
          price: product.price,
        });
        await itemRepo.save(orderItem);
        total += Number(product.price) * itemDto.quantity;
        await productRepo.update(product.id, { stock: stock - itemDto.quantity });
      }

      savedOrder.total = total;
      await orderRepo.save(savedOrder);

      return this.findOne(savedOrder.id);
    });
  }

  async updateStatus(id: number, status: OrderStatus): Promise<Order> {
    const order = await this.findOne(id);
    order.status = status;
    return this.ordersRepository.save(order);
  }

  async processPayment(orderId: number): Promise<{ success: boolean; transactionId: string }> {
    const order = await this.findOne(orderId);

    let lastError: Error | undefined;
    for (let attempt = 0; attempt < PAYMENT_MAX_RETRIES; attempt++) {
      try {
        const result = await paymentService.processPayment(orderId, Number(order.total));

        if (result.success) {
          order.status = OrderStatus.CONFIRMED;
          await this.ordersRepository.save(order);
          return result;
        }
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt < PAYMENT_MAX_RETRIES - 1) {
          await new Promise(resolve => setTimeout(resolve, PAYMENT_RETRY_DELAY_MS));
        }
      }
    }

    throw new ServiceUnavailableException(
      lastError?.message ?? 'Payment could not be processed after multiple attempts',
    );
  }

  async cancel(id: number): Promise<Order> {
    const order = await this.findOne(id);

    if (order.status !== OrderStatus.PENDING) {
      throw new BadRequestException('Only pending orders can be cancelled');
    }

    await this.ordersRepository.manager.transaction(async (manager) => {
      const productRepo = manager.getRepository(Product);
      for (const item of order.items) {
        const product = await productRepo.findOne({ where: { id: item.productId } });
        if (product) {
          await productRepo.update(product.id, {
            stock: Number(product.stock) + item.quantity,
          });
        }
      }
      await manager.getRepository(Order).update(id, { status: OrderStatus.CANCELLED });
    });

    return this.findOne(id);
  }

  async getOrderWithFullDetails(id: number): Promise<any> {
    const order = await this.ordersRepository.findOne({
      where: { id },
      relations: ['user', 'items', 'items.product', 'items.product.category'],
    });

    if (!order) {
      throw new NotFoundException(`Order #${id} not found`);
    }

    const { user, items, ...orderFields } = order;
    return {
      ...orderFields,
      user: user ? { id: user.id, email: user.email, name: user.name, isActive: user.isActive, createdAt: user.createdAt } : null,
      items,
    };
  }
}
