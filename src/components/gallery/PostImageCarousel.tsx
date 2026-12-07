import {Carousel} from '@heroui-pro/react/carousel';
import './carousel-vendor.css';
import styles from './PostImageCarousel.module.css';

export interface CarouselImage {
  src: string;
  title: string;
  alt: string;
}

const options = {
  breakpoints: {'(prefers-reduced-motion: reduce)': {duration: 0}},
};

export default function PostImageCarousel({images}: {images: CarouselImage[]}) {
  return (
    <Carousel aria-label="周刊封面图集" className={styles.carousel} data-book-island data-post-image-carousel opts={options}>
      <Carousel.Content>
        {images.map(({src, title, alt}, index) => (
          <Carousel.Item key={src} aria-label={title}>
            <figure className={styles.slide}>
              <img
                alt={alt}
                className={styles.image}
                decoding="async"
                draggable={false}
                height={800}
                loading={index === 0 ? 'eager' : 'lazy'}
                src={src}
                width={1280}
              />
              <figcaption className={styles.caption}>{title}</figcaption>
            </figure>
          </Carousel.Item>
        ))}
      </Carousel.Content>
      <Carousel.Previous aria-label="上一张封面" className={styles.arrow} />
      <Carousel.Next aria-label="下一张封面" className={styles.arrow} />
      <Carousel.Thumbnails aria-label="直接选择封面" className={styles.selectors}>
        {images.map(({src, title}, index) => (
          <Carousel.Thumbnail aria-label={`查看${title}`} className={styles.thumbnail} index={index} key={src}>
            {title}
          </Carousel.Thumbnail>
        ))}
      </Carousel.Thumbnails>
    </Carousel>
  );
}
